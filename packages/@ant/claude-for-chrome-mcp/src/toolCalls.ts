import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { askUserInstruction } from "./browserTools.js";
import {
  ExtensionDisconnectedMidCallError,
  NoExtensionConnectedError,
  SocketConnectionError,
  ToolCallTimeoutError,
} from "./mcpSocketClient.js";
import type {
  ChromeExtensionInfo,
  ClaudeForChromeContext,
  PermissionOverrides,
  SocketClient,
} from "./types.js";

/** Socket clients whose choice of browser is settled for this session. */
const resolvedClients = new WeakMap<SocketClient, boolean>();

/** Forget the settled browser of a client, and its selection. */
export function clearBrowserResolution(socketClient: SocketClient): void {
  resolvedClients.delete(socketClient);
  socketClient.clearSelection?.();
}

export const handleToolCall = async (
  context: ClaudeForChromeContext,
  socketClient: SocketClient,
  name: string,
  args: Record<string, unknown>,
  permissionOverrides?: PermissionOverrides,
): Promise<CallToolResult> => {
  // Handle the browser tools outside the normal tool call flow (they manage
  // their own connection)
  if (name === "switch_browser") {
    return handleSwitchBrowser(context, socketClient);
  }
  if (name === "list_connected_browsers") {
    return handleListConnectedBrowsers(context, socketClient);
  }
  if (name === "select_browser") {
    return handleSelectBrowser(context, socketClient, args);
  }

  try {
    const isConnected = await socketClient.ensureConnected();

    context.logger.silly(
      `[${context.serverName}] Server is connected: ${isConnected}. Received tool call: ${name} with args: ${JSON.stringify(args)}.`,
    );

    if (isConnected) {
      const choiceNeeded = await requireBrowserChoice(context, socketClient);
      if (choiceNeeded) return choiceNeeded;
      return await handleToolCallConnected(
        context,
        socketClient,
        name,
        args,
        permissionOverrides,
      );
    }

    return handleToolCallDisconnected(context);
  } catch (error) {
    context.logger.info(`[${context.serverName}] Error calling tool:`, error);

    if (
      error instanceof SocketConnectionError ||
      error instanceof NoExtensionConnectedError
    ) {
      return handleToolCallDisconnected(context);
    }

    if (error instanceof ToolCallTimeoutError) {
      return {
        content: [
          {
            type: "text",
            text: `The "${name}" tool did not respond in time. The Chrome extension is connected but the page may be loading, unresponsive, or waiting on a permission prompt in the extension side panel. Try a lighter operation (e.g., "get_page_text" instead of a screenshot) or ask the user to check the page and any pending prompts.`,
          },
        ],
        isError: true,
        _meta: { isBridgeTimeout: true },
      };
    }

    if (error instanceof ExtensionDisconnectedMidCallError) {
      return {
        content: [
          {
            type: "text",
            text: `The "${name}" tool call failed because the Chrome extension disconnected mid-operation. This is usually transient (Chrome service worker restart, tab closed, network blip) and the extension often reconnects automatically. Retry the same tool call in a few seconds. If it keeps failing, ask the user to switch to Chrome (which wakes the extension) or check that the extension is still logged in.`,
          },
        ],
        isError: true,
      };
    }

    return {
      content: [
        {
          type: "text",
          text: `Error calling tool, please try again. : ${error instanceof Error ? error.message : String(error)}`,
        },
      ],
      isError: true,
    };
  }
};

async function handleToolCallConnected(
  context: ClaudeForChromeContext,
  socketClient: SocketClient,
  name: string,
  args: Record<string, unknown>,
  permissionOverrides?: PermissionOverrides,
): Promise<CallToolResult> {
  const response = await socketClient.callTool(name, args, permissionOverrides);

  context.logger.silly(
    `[${context.serverName}] Received result from socket bridge: ${JSON.stringify(response)}`,
  );

  if (response === null || response === undefined) {
    return {
      content: [{ type: "text", text: "Tool execution completed" }],
    };
  }

  // Response will have either result or error field
  const { result, error } = response as {
    result?: { content: unknown[] | string };
    error?: { content: unknown[] | string };
  };

  // Determine which field has the content and whether it's an error
  const contentData = error || result;
  const isError = !!error;

  if (!contentData) {
    return {
      content: [{ type: "text", text: "Tool execution completed" }],
    };
  }

  if (isError && isAuthenticationError(contentData.content)) {
    context.onAuthenticationError();
  }

  const { content } = contentData;

  if (content && Array.isArray(content)) {
    if (isError) {
      return {
        content: content.map((item: unknown) => {
          if (typeof item === "object" && item !== null && "type" in item) {
            return item;
          }

          return { type: "text", text: String(item) };
        }),
        isError: true,
      } as CallToolResult;
    }

    const convertedContent = content.map((item: unknown) => {
      if (
        typeof item === "object" &&
        item !== null &&
        "type" in item &&
        "source" in item
      ) {
        const typedItem = item;
        if (
          typedItem.type === "image" &&
          typeof typedItem.source === "object" &&
          typedItem.source !== null &&
          "data" in typedItem.source
        ) {
          return {
            type: "image",
            data: typedItem.source.data,
            mimeType:
              "media_type" in typedItem.source
                ? typedItem.source.media_type || "image/png"
                : "image/png",
          };
        }
      }

      if (typeof item === "object" && item !== null && "type" in item) {
        return item;
      }

      return { type: "text", text: String(item) };
    });

    return {
      content: convertedContent,
      isError,
    } as CallToolResult;
  }

  // Handle string content
  if (typeof content === "string") {
    return {
      content: [{ type: "text", text: content }],
      isError,
    } as CallToolResult;
  }

  // Fallback for unexpected result format
  context.logger.warn(
    `[${context.serverName}] Unexpected result format from socket bridge`,
    response,
  );

  return {
    content: [{ type: "text", text: JSON.stringify(response) }],
    isError,
  };
}

function handleToolCallDisconnected(
  context: ClaudeForChromeContext,
): CallToolResult {
  const text = context.onToolCallDisconnected();
  return {
    content: [{ type: "text", text }],
  };
}

/** Display name of a browser: cleaned and cut, "Browser N" when empty. */
function browserName(ext: ChromeExtensionInfo, index: number): string {
  // eslint-disable-next-line no-control-regex
  const name = (ext.name ?? "").replace(/[\r\n\t\u0000-\u001f]/g, " ").trim();
  if (!name) return `Browser ${index + 1}`;
  return name.length > 50 ? `${name.slice(0, 50)}…` : name;
}

/**
 * The gate before a tool call reaches the extension: with more than one browser
 * connected and none chosen, answer with the list and ask the model to have the
 * user choose. Returns null when the call may go on.
 */
async function requireBrowserChoice(
  context: ClaudeForChromeContext,
  socketClient: SocketClient,
): Promise<CallToolResult | null> {
  if (!socketClient.listConnectedExtensions) {
    resolvedClients.set(socketClient, true);
    return null;
  }
  if (resolvedClients.get(socketClient) && socketClient.hasActiveSelection?.()) {
    return null;
  }
  resolvedClients.delete(socketClient);

  const extensions = await socketClient.listConnectedExtensions();
  const deviceIds = extensions.map((e) => e.deviceId);
  if (extensions.length === 0) return null;
  if (extensions.length === 1) {
    resolvedClients.set(socketClient, true);
    return null;
  }

  // The selected (or persisted) browser is still there, and no browser has
  // appeared since it was paired
  const selectedId = socketClient.getSelectedDeviceId?.();
  if (selectedId && extensions.some((e) => e.deviceId === selectedId)) {
    const pairedFrom = context.getPairedFromDeviceIds?.();
    const newDevice =
      pairedFrom !== undefined &&
      pairedFrom.length > 0 &&
      deviceIds.some((id) => !pairedFrom.includes(id));
    if (!newDevice) {
      resolvedClients.set(socketClient, true);
      return null;
    }
  }

  const list = extensions
    .slice(0, 8)
    .map(
      (e, i) =>
        `${i + 1}. ${browserName(e, i)} (${e.osPlatform ?? "unknown OS"}) — deviceId: ${e.deviceId}`,
    )
    .join("\n");
  const more =
    extensions.length > 8 ? `\n…and ${extensions.length - 8} more` : "";
  return {
    content: [
      {
        type: "text",
        text: `Multiple Chrome browsers are connected to this account and none has been selected for this session. ${askUserInstruction(context.askUserToolName)}\n\nConnected browsers:\n${list}${more}`,
      },
    ],
    isError: true,
  };
}

/** Handle the list_connected_browsers tool call. */
async function handleListConnectedBrowsers(
  context: ClaudeForChromeContext,
  socketClient: SocketClient,
): Promise<CallToolResult> {
  if (!context.bridgeConfig || !socketClient.listConnectedExtensions) {
    return {
      content: [
        {
          type: "text",
          text: "Listing browsers is only available with bridge connections.",
        },
      ],
      isError: true,
    };
  }

  const isConnected = await socketClient.ensureConnected();
  if (!isConnected) {
    return handleToolCallDisconnected(context);
  }

  const extensions = await socketClient.listConnectedExtensions();
  const browsers = extensions.map((e, i) => ({
    ...e,
    name: browserName(e, i),
  }));
  const content: Array<{ type: "text"; text: string }> = [
    { type: "text", text: JSON.stringify(browsers) },
  ];
  if (extensions.length > 1) {
    content.push({
      type: "text",
      text: `${extensions.length} browsers are connected. ${askUserInstruction(context.askUserToolName)}`,
    });
  }
  return { content };
}

/** Handle the select_browser tool call. */
async function handleSelectBrowser(
  context: ClaudeForChromeContext,
  socketClient: SocketClient,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  const deviceId = typeof args.deviceId === "string" ? args.deviceId : "";
  if (
    !context.bridgeConfig ||
    !socketClient.selectExtensionById ||
    !socketClient.listConnectedExtensions ||
    !deviceId
  ) {
    return {
      content: [
        {
          type: "text",
          text: "select_browser requires a bridge connection and a deviceId argument.",
        },
      ],
      isError: true,
    };
  }

  const isConnected = await socketClient.ensureConnected();
  if (!isConnected) {
    return handleToolCallDisconnected(context);
  }

  const extensions = await socketClient.listConnectedExtensions();
  const chosen = extensions.find((e) => e.deviceId === deviceId);
  if (!chosen) {
    return {
      content: [
        {
          type: "text",
          text: `No connected browser has deviceId "${deviceId}". Call list_connected_browsers to see currently connected browsers.`,
        },
      ],
      isError: true,
    };
  }

  const name = browserName(chosen, extensions.indexOf(chosen));
  socketClient.selectExtensionById(deviceId, name);
  resolvedClients.set(socketClient, true);
  return {
    content: [{ type: "text", text: `Connected to browser "${name}".` }],
  };
}

/**
 * Handle switch_browser tool call. Broadcasts a pairing request and blocks
 * until a browser responds or timeout.
 */
async function handleSwitchBrowser(
  context: ClaudeForChromeContext,
  socketClient: SocketClient,
): Promise<CallToolResult> {
  if (!context.bridgeConfig) {
    return {
      content: [
        {
          type: "text",
          text: "Browser switching is only available with bridge connections.",
        },
      ],
      isError: true,
    };
  }

  const isConnected = await socketClient.ensureConnected();
  if (!isConnected) {
    return handleToolCallDisconnected(context);
  }

  const result = (await socketClient.switchBrowser?.()) ?? null;

  if (result === "no_other_browsers") {
    return {
      content: [
        {
          type: "text",
          text: "No other browsers available to switch to. Open Chrome with the Claude extension in another browser to switch.",
        },
      ],
      isError: false,
    };
  }

  if (result) {
    resolvedClients.set(socketClient, true);
    return {
      content: [
        {
          type: "text",
          text: `Connected to browser "${browserName(
            { deviceId: result.deviceId, name: result.name, connectedAt: 0 },
            0,
          )}".`,
        },
      ],
    };
  }

  return {
    content: [
      {
        type: "text",
        text: "No browser responded within the timeout. Make sure Chrome is open with the Claude extension installed, then try again.",
      },
    ],
    isError: true,
  };
}

function contentToText(content: unknown[] | string): string {
  if (!Array.isArray(content)) return String(content);
  return content
    .map((item) => {
      if (typeof item === "string") return item;
      if (
        typeof item === "object" &&
        item !== null &&
        "text" in item &&
        typeof item.text === "string"
      ) {
        return item.text;
      }
      return "";
    })
    .join(" ");
}

/**
 * Check if the error content indicates an authentication issue
 */
function isAuthenticationError(content: unknown[] | string): boolean {
  return contentToText(content).toLowerCase().includes("re-authenticated");
}
