/**
 * Exporters that providers can be built with before the real OTLP exporters are
 * loaded: batches are queued until setDelegate() hands them over.
 */

import { type ExportResult, ExportResultCode } from '@opentelemetry/core'
import type {
  LogRecordExporter,
  ReadableLogRecord,
} from '@opentelemetry/sdk-logs'
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base'

// Batches kept while there is no delegate; past this the oldest one is dropped
const MAX_BUFFERED_BATCHES = 64

const SUCCESS_RESULT: ExportResult = { code: ExportResultCode.SUCCESS }

function failedResult(message: string): ExportResult {
  return { code: ExportResultCode.FAILED, error: new Error(message) }
}

// A replayed batch was already answered with success when it was queued
function ignoreResult(): void {}

export class DeferredSpanExporter implements SpanExporter {
  private delegate: SpanExporter | undefined
  private buffer: ReadableSpan[][] = []
  private shutDown = false

  setDelegate(delegate: SpanExporter): void {
    if (this.shutDown) {
      delegate.shutdown().catch(() => {})
      return
    }
    this.delegate = delegate
    const queued = this.buffer
    this.buffer = []
    for (const spans of queued) delegate.export(spans, ignoreResult)
  }

  export(
    spans: ReadableSpan[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    if (this.shutDown) {
      resultCallback(failedResult('Exporter has been shut down'))
      return
    }
    if (this.delegate) {
      this.delegate.export(spans, resultCallback)
      return
    }
    if (this.buffer.length >= MAX_BUFFERED_BATCHES) this.buffer.shift()
    this.buffer.push(spans)
    resultCallback(SUCCESS_RESULT)
  }

  async forceFlush(): Promise<void> {
    if (this.delegate?.forceFlush) await this.delegate.forceFlush()
  }

  async shutdown(): Promise<void> {
    this.shutDown = true
    this.buffer = []
    if (this.delegate) await this.delegate.shutdown()
  }
}

export class DeferredLogRecordExporter implements LogRecordExporter {
  private delegate: LogRecordExporter | undefined
  private buffer: ReadableLogRecord[][] = []
  private shutDown = false

  setDelegate(delegate: LogRecordExporter): void {
    if (this.shutDown) {
      delegate.shutdown().catch(() => {})
      return
    }
    this.delegate = delegate
    const queued = this.buffer
    this.buffer = []
    for (const records of queued) delegate.export(records, ignoreResult)
  }

  export(
    records: ReadableLogRecord[],
    resultCallback: (result: ExportResult) => void,
  ): void {
    if (this.shutDown) {
      resultCallback(failedResult('Exporter has been shut down'))
      return
    }
    if (this.delegate) {
      this.delegate.export(records, resultCallback)
      return
    }
    if (this.buffer.length >= MAX_BUFFERED_BATCHES) this.buffer.shift()
    this.buffer.push(records)
    resultCallback(SUCCESS_RESULT)
  }

  async shutdown(): Promise<void> {
    this.shutDown = true
    this.buffer = []
    if (this.delegate) await this.delegate.shutdown()
  }
}
