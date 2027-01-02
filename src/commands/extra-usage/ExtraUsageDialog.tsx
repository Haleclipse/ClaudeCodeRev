/**
 * Inline /usage-credits dialog: turns usage credits on, buys credits, and sets
 * auto-reload and the monthly spend limit without leaving the terminal.
 */

import figures from 'figures'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Select } from '../../components/CustomSelect/select.js'
import { Byline } from '../../components/design-system/Byline.js'
import { ConfirmSelect } from '../../components/design-system/ConfirmSelect.js'
import { Dialog } from '../../components/design-system/Dialog.js'
import { KeyboardShortcutHint } from '../../components/design-system/KeyboardShortcutHint.js'
import { LoadingState } from '../../components/design-system/LoadingState.js'
import { ProgressBar } from '../../components/design-system/ProgressBar.js'
import { Ratchet } from '../../components/design-system/Ratchet.js'
import { AnimatedClawd } from '../../components/LogoV2/AnimatedClawd.js'
import TextInput from '../../components/TextInput.js'
import { useTerminalSize } from '../../hooks/useTerminalSize.js'
import type { KeyboardEvent } from '../../ink/events/keyboard-event.js'
import { Box, Text } from '../../ink.js'
import { useKeybindings } from '../../keybindings/useKeybinding.js'
import {
  type AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
  logEvent,
} from '../../services/analytics/index.js'
import {
  type AutoReloadSettings,
  enableExtraUsage,
  FALLBACK_BUNDLES,
  fetchPaymentMethod,
  fetchPrepaidBalance,
  fetchPurchaseStatus,
  getAvailableBundles,
  getUserFacingErrorMessage,
  type PaymentMethod,
  type PrepaidBalance,
  type PrepaidBundle,
  previewTax,
  purchaseCredits,
  type TaxPreview,
  updateAutoReload,
  updateSpendLimit,
} from '../../services/api/extraUsage.js'
import { type ExtraUsage, fetchUtilization } from '../../services/api/usage.js'
import { getMockExtraUsage } from '../../services/mockRateLimits.js'
import type { LocalJSXCommandOnDone } from '../../types/command.js'
import { openBrowser } from '../../utils/browser.js'
import { saveGlobalConfig } from '../../utils/config.js'
import { currencySymbol, formatMinorUnits } from '../../utils/currency.js'
import { logForDebugging } from '../../utils/debug.js'
import { errorMessage, isExpectedNetworkError } from '../../utils/errors.js'
import { logError } from '../../utils/log.js'

type EnabledStep = {
  s: 'enabled'
  usage: ExtraUsage
  balance: PrepaidBalance | null
  pm: PaymentMethod | null
}

type Step =
  | { s: 'loading' }
  | { s: 'error'; msg: string }
  | { s: 'not_enabled'; pm: PaymentMethod | null }
  | { s: 'enabling'; work: Promise<boolean> }
  | EnabledStep
  | { s: 'buy_select'; pm: PaymentMethod }
  | { s: 'buy_custom'; pm: PaymentMethod; cents?: number }
  | { s: 'buy_confirm'; pm: PaymentMethod; cents: number; bundle?: PrepaidBundle }
  | { s: 'buy_purchasing' }
  | { s: 'buy_polling'; purchaseId: string; credit: number }
  | { s: 'buy_success'; credit: number }
  | { s: 'adjust_limit'; current: number | null }
  | { s: 'adjusting' }
  | {
      s: 'auto_reload_config'
      current: AutoReloadSettings | null | undefined
      pm: PaymentMethod
    }
  | { s: 'auto_reload_saving'; enabled: boolean; work: Promise<boolean> }

type OverviewAction =
  | 'auto_reload'
  | 'buy'
  | 'continue'
  | 'adjust'
  | 'manage'

const HELP_ARTICLE_URL =
  'https://support.claude.com/en/articles/12429409-extra-usage-for-paid-claude-plans'
const USAGE_SETTINGS_URL = 'https://claude.ai/settings/usage'
const CONSUMER_TERMS_URL = 'https://www.anthropic.com/legal/consumer-terms'
// Purchase status polling
const POLL_INTERVAL_MS = 2000
const MAX_POLL_ATTEMPTS = 30
// Smallest custom purchase in USD, in cents
const MIN_CUSTOM_PURCHASE_CENTS = 500
// USD auto-reload tops up at least this much above the threshold, in cents
const MIN_RELOAD_GAP_CENTS = 1000

export function ExtraUsageDialog({
  onDone,
}: {
  onDone: LocalJSXCommandOnDone
}): React.ReactNode {
  const [step, setStep] = useState<Step>({ s: 'loading' })
  return (
    <Ratchet>
      <ExtraUsageFlow onDone={onDone} step={step} setStep={setStep} />
    </Ratchet>
  )
}

/** One screen per step of the flow. */
function ExtraUsageFlow({
  onDone,
  step,
  setStep,
}: {
  onDone: LocalJSXCommandOnDone
  step: Step
  setStep: (step: Step) => void
}): React.ReactNode {
  const [currency, setCurrency] = useState('USD')
  const [bundles, setBundles] = useState<PrepaidBundle[]>([])
  const [stripeProductId, setStripeProductId] = useState<string | undefined>()
  const load = useCallback(
    async (showLoading = true) => {
      if (showLoading) setStep({ s: 'loading' })
      try {
        const mock = getMockExtraUsage()
        let extraUsage: ExtraUsage | undefined
        if (mock) {
          extraUsage = {
            is_enabled: mock.isEnabled,
            monthly_limit: mock.spendLimitCents,
            used_credits: mock.usedCents,
            currency: mock.currency,
            utilization:
              mock.spendLimitCents && mock.spendLimitCents > 0
                ? (mock.usedCents / mock.spendLimitCents) * 100
                : 0,
          }
        }
        const [utilization, balance, paymentMethod, bundlesResponse] =
          await Promise.all([
            extraUsage ? Promise.resolve(null) : fetchUtilization(),
            fetchPrepaidBalance(),
            fetchPaymentMethod(),
            getAvailableBundles(),
          ])
        setCurrency(
          (bundlesResponse?.currency ?? balance?.currency ?? 'USD').toUpperCase(),
        )
        const serverBundles = bundlesResponse?.bundles ?? []
        setBundles(serverBundles.length > 0 ? serverBundles : FALLBACK_BUNDLES)
        setStripeProductId(bundlesResponse?.stripe_product_id)
        if (!extraUsage && utilization === null) {
          setStep({
            s: 'error',
            msg: "Couldn't load usage credit status — try /login if your session expired.",
          })
          return
        }
        extraUsage ??= utilization?.extra_usage ?? {
          is_enabled: false,
          monthly_limit: null,
          used_credits: null,
          utilization: null,
        }
        if (!extraUsage.is_enabled) {
          setStep({ s: 'not_enabled', pm: paymentMethod })
          return
        }
        setStep({ s: 'enabled', usage: extraUsage, balance, pm: paymentMethod })
      } catch (error) {
        logForDebugging(`Failed to load extra usage status: ${error}`, {
          level: 'error',
        })
        setStep({ s: 'error', msg: "Couldn't load usage credit status" })
      }
    },
    [setStep],
  )

  useEffect(() => {
    logEvent('tengu_extra_usage_inline_dialog_shown', {})
    void load()
  }, [load])

  function cancel(fromStep: string): void {
    logEvent('tengu_extra_usage_inline_dialog_cancel', {
      from_step:
        fromStep as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    onDone(undefined, { display: 'skip' })
  }

  function enable(): void {
    logEvent('tengu_extra_usage_inline_dialog_enable_confirm', {})
    setStep({
      s: 'enabling',
      work: enableExtraUsage().then(async success => {
        logEvent('tengu_extra_usage_inline_dialog_enable_result', { success })
        if (!success) return false
        if (!getMockExtraUsage()) {
          saveGlobalConfig(current => {
            if (!current.oauthAccount) return current
            if (current.oauthAccount.hasExtraUsageEnabled === true) {
              return current
            }
            return {
              ...current,
              oauthAccount: {
                ...current.oauthAccount,
                hasExtraUsageEnabled: true,
              },
            }
          })
        }
        await load(false)
        return true
      }),
    })
  }

  function handleEnableDone(success: boolean): void {
    if (!success) {
      setStep({ s: 'error', msg: "Couldn't turn on usage credits" })
    }
  }

  function handleOverviewAction(
    action: OverviewAction,
    enabled: EnabledStep,
  ): void {
    switch (action) {
      case 'continue':
        onDone('Continuing with usage credits')
        break
      case 'buy':
        if (!enabled.pm) {
          logEvent('tengu_extra_usage_inline_dialog_fallback_browser', {
            reason:
              'no_payment_method' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
          onDone(
            `No card on file — add a payment method at ${USAGE_SETTINGS_URL}`,
          )
        } else {
          setStep({ s: 'buy_select', pm: enabled.pm })
        }
        break
      case 'adjust':
        setStep({ s: 'adjust_limit', current: enabled.usage.monthly_limit })
        break
      case 'auto_reload':
        if (!enabled.pm) {
          logEvent('tengu_extra_usage_inline_dialog_fallback_browser', {
            reason:
              'no_payment_method' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
          })
          onDone(
            `No card on file — add a payment method at ${USAGE_SETTINGS_URL}`,
          )
        } else {
          setStep({
            s: 'auto_reload_config',
            current: enabled.balance?.auto_reload_settings,
            pm: enabled.pm,
          })
        }
        break
      case 'manage':
        void openBrowser(USAGE_SETTINGS_URL)
        onDone(`Opening ${USAGE_SETTINGS_URL}`)
        break
    }
  }

  function saveAutoReload(
    enabled: boolean,
    thresholdCents?: number,
    reloadToCents?: number,
  ): void {
    logEvent('tengu_extra_usage_inline_dialog_auto_reload', {
      enabled,
      threshold_cents: thresholdCents,
      reload_to_cents: reloadToCents,
      currency:
        currency as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    const update = updateAutoReload(
      enabled,
      thresholdCents,
      reloadToCents,
      currency,
    )
    const work = enabled
      ? update.then(async saved => {
          if (saved) await load(false)
          return saved
        })
      : update
    setStep({ s: 'auto_reload_saving', enabled, work })
  }

  function handleAutoReloadDone(saved: boolean, enabled: boolean): void {
    if (!saved) {
      setStep({ s: 'error', msg: 'Failed to update auto-reload' })
      return
    }
    if (!enabled) void load()
  }

  async function purchase(
    cents: number,
    bundle?: PrepaidBundle,
  ): Promise<void> {
    logEvent('tengu_extra_usage_inline_dialog_buy_confirm', {
      amount_cents: cents,
      preset: !!bundle,
      currency:
        currency as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    setStep({ s: 'buy_purchasing' })
    const credit = bundle?.local_credit_minor_units ?? cents
    try {
      // Only a bundle from the server has an id to order it by
      const result = await purchaseCredits(
        bundle?.id
          ? { kind: 'bundle', bundle }
          : { kind: 'custom', amountCents: cents },
      )
      if (result.payment_status === 'success') {
        logEvent('tengu_extra_usage_inline_dialog_buy_result', {
          status:
            'success' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        setStep({ s: 'buy_success', credit })
      } else if (
        result.payment_status === 'pending_invoice' &&
        result.purchase_id
      ) {
        setStep({
          s: 'buy_polling',
          purchaseId: result.purchase_id,
          credit,
        })
      } else if (result.payment_status === 'requires_action') {
        logEvent('tengu_extra_usage_inline_dialog_buy_result', {
          status:
            '3ds_fallback' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
        })
        setStep({
          s: 'error',
          msg: `Your card requires additional verification — this purchase was not completed. Try again at ${USAGE_SETTINGS_URL}`,
        })
      } else {
        setStep({ s: 'error', msg: 'Unexpected purchase state' })
      }
    } catch (error) {
      const message = getUserFacingErrorMessage(error)
      if (
        isExpectedNetworkError(
          error,
          e => getUserFacingErrorMessage(e) !== null,
        )
      ) {
        logForDebugging(
          `Extra usage credit purchase failed: ${message ?? errorMessage(error)}`,
          { level: 'error' },
        )
      } else {
        logError(error)
      }
      logEvent('tengu_extra_usage_inline_dialog_buy_result', {
        status:
          'failed' as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
      setStep({
        s: 'error',
        msg: message ? `Purchase failed: ${message}` : 'Purchase failed',
      })
    }
  }

  async function saveSpendLimit(
    limitCents: number | null,
    previousCents: number | null,
  ): Promise<void> {
    logEvent('tengu_extra_usage_inline_dialog_adjust_limit', {
      old_cents: previousCents ?? undefined,
      new_cents: limitCents ?? undefined,
      unlimited: limitCents === null,
      currency:
        currency as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
    })
    setStep({ s: 'adjusting' })
    if (!(await updateSpendLimit(limitCents, currency)).ok) {
      setStep({ s: 'error', msg: 'Failed to update spend limit' })
      return
    }
    onDone(
      limitCents === null
        ? 'Monthly limit set to unlimited'
        : `Monthly limit updated to ${formatMinorUnits(limitCents, currency, 'whole')}`,
    )
  }

  switch (step.s) {
    case 'loading':
      return (
        <Box paddingTop={1}>
          <LoadingState message="Loading usage credit status…" />
        </Box>
      )
    case 'enabling':
      return (
        <CelebrationWaitView
          message="Turning on usage credits…"
          work={step.work}
          onDone={handleEnableDone}
        />
      )
    case 'adjusting':
      return (
        <Box paddingTop={1}>
          <LoadingState message="Updating spend limit…" />
        </Box>
      )
    case 'auto_reload_saving':
      return step.enabled ? (
        <CelebrationWaitView
          message="Turning on auto-reload…"
          work={step.work}
          onDone={saved => handleAutoReloadDone(saved, true)}
        />
      ) : (
        <LoadingWaitView
          message="Turning off auto-reload…"
          work={step.work}
          onDone={saved => handleAutoReloadDone(saved, false)}
        />
      )
    case 'buy_purchasing':
      return (
        <ProcessingView message="Processing payment… (may take a few seconds)" />
      )
    case 'buy_success': {
      const amount = formatMinorUnits(step.credit, currency)
      return (
        <SuccessView
          message={`Added ${amount} of usage credits`}
          onDone={() => onDone(`Added ${amount} of usage credits`)}
        />
      )
    }
    case 'buy_polling':
      return (
        <PurchasePollingView
          purchaseId={step.purchaseId}
          onSuccess={() =>
            setStep({ s: 'buy_success', credit: step.credit })
          }
          onError={msg => setStep({ s: 'error', msg })}
        />
      )
    case 'not_enabled':
      return (
        <EnableView
          pm={step.pm}
          onConfirm={enable}
          onCancel={() => cancel('not_enabled')}
        />
      )
    case 'enabled':
      return (
        <OverviewView
          step={step}
          currency={currency}
          onAction={action => handleOverviewAction(action, step)}
          onCancel={() => cancel('enabled')}
        />
      )
    case 'buy_select':
      return (
        <BundleSelectView
          pm={step.pm}
          presets={bundles}
          currency={currency}
          onConfirm={bundle =>
            setStep({
              s: 'buy_confirm',
              pm: step.pm,
              cents: bundle.local_price_minor_units,
              bundle,
            })
          }
          onCustom={() => setStep({ s: 'buy_custom', pm: step.pm })}
          onCancel={() => void load()}
        />
      )
    case 'buy_custom':
      return (
        <CustomAmountView
          pm={step.pm}
          initialCents={step.cents}
          currency={currency}
          onConfirm={cents =>
            setStep({ s: 'buy_confirm', pm: step.pm, cents })
          }
          onCancel={() => setStep({ s: 'buy_select', pm: step.pm })}
        />
      )
    case 'buy_confirm':
      return (
        <ConfirmPurchaseView
          pm={step.pm}
          cents={step.cents}
          bundle={step.bundle}
          currency={currency}
          stripeProductId={stripeProductId}
          onConfirm={() => purchase(step.cents, step.bundle)}
          onCancel={() =>
            setStep(
              step.bundle
                ? { s: 'buy_select', pm: step.pm }
                : { s: 'buy_custom', pm: step.pm, cents: step.cents },
            )
          }
        />
      )
    case 'adjust_limit':
      return (
        <SpendLimitView
          current={step.current}
          currency={currency}
          onConfirm={limitCents => saveSpendLimit(limitCents, step.current)}
          onCancel={() => void load()}
        />
      )
    case 'auto_reload_config':
      return (
        <AutoReloadView
          current={step.current}
          pm={step.pm}
          currency={currency}
          onSave={(thresholdCents, reloadToCents) =>
            saveAutoReload(true, thresholdCents, reloadToCents)
          }
          onTurnOff={() => saveAutoReload(false)}
          onCancel={() => void load()}
        />
      )
    case 'error':
      return <ErrorView msg={step.msg} onClose={() => cancel('error')} />
  }
}

function ErrorView({
  msg,
  onClose,
}: {
  msg: string
  onClose: () => void
}): React.ReactNode {
  useKeybindings(
    {
      'confirm:yes': () => {
        void openBrowser(USAGE_SETTINGS_URL)
        onClose()
      },
    },
    { context: 'Confirmation' },
  )
  return (
    <Dialog
      title="Usage credits"
      onCancel={onClose}
      color="error"
      inputGuide={
        <Byline>
          <KeyboardShortcutHint
            chord="enter"
            action={`open ${USAGE_SETTINGS_URL}`}
          />
          <KeyboardShortcutHint chord="escape" action="cancel" />
        </Byline>
      }
    >
      <Box flexDirection="column" gap={1}>
        <Text color="error">{msg}</Text>
      </Box>
    </Dialog>
  )
}

function formatCard(pm: PaymentMethod): string {
  return `${pm.brand ?? pm.type} ····${pm.last4 ?? ''}`
}

function EnableView({
  pm,
  onConfirm,
  onCancel,
}: {
  pm: PaymentMethod | null
  onConfirm: () => void
  onCancel: () => void
}): React.ReactNode {
  return (
    <Dialog
      title="Turn on usage credits"
      onCancel={onCancel}
      color="suggestion"
    >
      <Box flexDirection="column" gap={1}>
        <Text>Keep using Claude when you hit a limit.</Text>
        <Text dimColor>
          {pm
            ? `Card on file: ${formatCard(pm)}`
            : `No card on file — add one at ${USAGE_SETTINGS_URL} before buying.`}
        </Text>
        <Text dimColor>
          By turning on, you agree to turn on usage credits as defined in our Help
          Center article:{'\n'}
          {HELP_ARTICLE_URL}
        </Text>
        <ConfirmSelect
          confirmLabel="Turn on"
          cancelLabel="Cancel"
          onConfirm={onConfirm}
          onCancel={onCancel}
        />
      </Box>
    </Dialog>
  )
}

function OverviewView({
  step,
  currency,
  onAction,
  onCancel,
}: {
  step: EnabledStep
  currency: string
  onAction: (action: OverviewAction) => void
  onCancel: () => void
}): React.ReactNode {
  const { columns } = useTerminalSize()
  const width = Math.min(columns - 6, 50)
  const { usage, balance } = step
  const used =
    usage.used_credits !== null
      ? formatMinorUnits(usage.used_credits, currency)
      : '—'
  const limit =
    usage.monthly_limit !== null
      ? formatMinorUnits(usage.monthly_limit, currency, 'whole')
      : 'Unlimited'
  const percentUsed =
    usage.utilization !== null ? Math.round(usage.utilization) : 0
  const balanceAmount = balance
    ? formatMinorUnits(balance.amount, currency)
    : '—'
  const autoReloadOn = balance?.auto_reload_settings?.enabled === true
  const now = new Date()
  const resetDate = new Date(
    now.getFullYear(),
    now.getMonth() + 1,
    1,
  ).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
  const options: { label: string; value: OverviewAction }[] = [
    {
      label: `${balanceAmount} balance · auto-reload ${autoReloadOn ? 'on' : 'off'}\n`,
      value: 'auto_reload',
    },
    { label: 'Buy more', value: 'buy' },
    { label: 'Continue with usage credits', value: 'continue' },
    { label: 'Adjust monthly limit', value: 'adjust' },
    { label: 'Manage on claude.ai', value: 'manage' },
  ]
  return (
    <Dialog title="Usage credits" onCancel={onCancel} color="suggestion">
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Box flexDirection="row" gap={1}>
            <Text>{used} spent</Text>
            <ProgressBar
              ratio={percentUsed / 100}
              width={width}
              fillColor="rate_limit_fill"
              emptyColor="rate_limit_empty"
            />
            <Text>{percentUsed}% used</Text>
          </Box>
          <Text dimColor>
            Resets {resetDate} · {limit} monthly limit
          </Text>
        </Box>
        <Select
          options={options}
          onChange={onAction}
          onCancel={onCancel}
          visibleOptionCount={options.length}
        />
      </Box>
    </Dialog>
  )
}

function BundleSelectView({
  pm,
  presets,
  currency,
  onConfirm,
  onCustom,
  onCancel,
}: {
  pm: PaymentMethod
  presets: PrepaidBundle[]
  currency: string
  onConfirm: (bundle: PrepaidBundle) => void
  onCustom: () => void
  onCancel: () => void
}): React.ReactNode {
  const options = [
    ...presets.map((bundle, index) => {
      const savedPercent =
        bundle.credit_minor_units > 0
          ? Math.round(
              (bundle.discount_minor_units / bundle.credit_minor_units) * 100,
            )
          : 0
      return {
        label: formatMinorUnits(
          bundle.local_credit_minor_units,
          currency,
          'fit',
        ),
        description: savedPercent > 0 ? `Save ${savedPercent}%` : undefined,
        value: `p${index}`,
      }
    }),
    { label: 'Custom amount…', value: 'custom' },
    { label: 'Cancel', value: 'cancel' },
  ]
  function handleChange(value: string): void {
    if (value === 'custom') return onCustom()
    if (value === 'cancel') return onCancel()
    const index = Number(value.slice(1))
    onConfirm(presets[index]!)
  }
  return (
    <Dialog title="Buy usage credits" onCancel={onCancel} color="suggestion">
      <Box flexDirection="column" gap={1}>
        <Text dimColor>Payment: {formatCard(pm)}</Text>
        <Select
          options={options}
          onChange={handleChange}
          onCancel={onCancel}
          visibleOptionCount={options.length}
        />
        <Text dimColor>
          By confirming, you allow Anthropic to charge your card in the amount
          above.
        </Text>
      </Box>
    </Dialog>
  )
}

/** A label and value at the two ends of one row. */
function PriceRow({
  label,
  value,
  bold,
  dim,
}: {
  label: string
  value: string
  bold?: boolean
  dim?: boolean
}): React.ReactNode {
  return (
    <Box justifyContent="space-between">
      <Text dimColor={dim} bold={bold}>
        {label}
      </Text>
      <Text dimColor={dim} bold={bold}>
        {value}
      </Text>
    </Box>
  )
}

function ConfirmPurchaseView({
  pm,
  cents,
  bundle,
  currency,
  stripeProductId,
  onConfirm,
  onCancel,
}: {
  pm: PaymentMethod
  cents: number
  bundle?: PrepaidBundle
  currency: string
  stripeProductId: string | undefined
  onConfirm: () => void
  onCancel: () => void
}): React.ReactNode {
  const credit = bundle ? bundle.local_credit_minor_units : cents
  const discount = credit - cents
  const discountPercent =
    credit > 0 && discount > 0 ? Math.round((discount / credit) * 100) : 0
  const [tax, setTax] = useState<TaxPreview | null | 'loading'>('loading')
  useEffect(() => {
    let active = true
    void previewTax(cents, currency, stripeProductId).then(preview => {
      if (active) setTax(preview)
    })
    return () => {
      active = false
    }
  }, [cents, currency, stripeProductId])

  const taxPending = tax === 'loading'
  const taxUnavailable = tax === null
  const taxCents = taxPending || taxUnavailable ? 0 : tax.tax_minor_units
  const total = cents + taxCents
  const options = taxUnavailable
    ? [{ label: 'Go back', value: 'no' }]
    : [
        {
          label: taxPending
            ? 'Pay (calculating…)'
            : `Pay ${formatMinorUnits(total, currency)} now`,
          value: 'yes',
          disabled: taxPending,
        },
        { label: 'Go back', value: 'no' },
      ]
  const { columns } = useTerminalSize()
  const lineWidth = Math.max(0, Math.min(columns - 6, 44))
  const taxLabel =
    taxPending || taxUnavailable ? 'Tax' : (tax.tax_label ?? 'Tax')
  const rule = <Text dimColor>{'─'.repeat(lineWidth)}</Text>

  return (
    <Dialog title="Buy usage credits" onCancel={onCancel} color="suggestion">
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column" width={lineWidth}>
          <PriceRow
            label="Subtotal"
            value={formatMinorUnits(credit, currency)}
          />
          {discount > 0 && (
            <>
              <PriceRow
                label={`Discount${discountPercent > 0 ? ` (${discountPercent}%)` : ''}`}
                value={`−${formatMinorUnits(discount, currency)}`}
              />
              {rule}
              <PriceRow
                label="Subtotal after discount"
                value={formatMinorUnits(cents, currency)}
              />
            </>
          )}
          {taxPending ? (
            <PriceRow label={taxLabel} value="…" dim />
          ) : taxUnavailable ? (
            <PriceRow label={taxLabel} value="—" dim />
          ) : (
            <PriceRow
              label={`${taxLabel} (${formatPercent(tax.tax_rate_pct)})`}
              value={formatMinorUnits(tax.tax_minor_units, currency)}
            />
          )}
          {rule}
          <PriceRow
            label="Total due"
            value={
              taxPending
                ? '…'
                : taxUnavailable
                  ? '—'
                  : formatMinorUnits(total, currency)
            }
            bold
          />
        </Box>
        <Box width={lineWidth}>
          <Text>Payment </Text>
          <Text dimColor>{formatCard(pm)}</Text>
        </Box>
        {taxUnavailable && (
          <Text color="warning">{`Couldn't calculate tax. Try again, or buy at ${USAGE_SETTINGS_URL}`}</Text>
        )}
        <Select
          options={options}
          onChange={value => (value === 'yes' ? onConfirm() : onCancel())}
          onCancel={onCancel}
          visibleOptionCount={2}
        />
        {!taxUnavailable && (
          <Text dimColor>
            By confirming, you allow Anthropic to charge your card in the amount
            above.
          </Text>
        )}
      </Box>
    </Dialog>
  )
}

function formatPercent(rate: number): string {
  return `${Number(rate.toFixed(2))}%`
}

function CustomAmountView({
  pm,
  initialCents,
  currency,
  onConfirm,
  onCancel,
}: {
  pm: PaymentMethod
  initialCents: number | undefined
  currency: string
  onConfirm: (cents: number) => void
  onCancel: () => void
}): React.ReactNode {
  return (
    <AmountInputView
      title="Buy usage credits"
      subtitle={`Payment: ${formatCard(pm)}`}
      initial={initialCents ? String(initialCents / 100) : '75'}
      minCents={currency === 'USD' ? MIN_CUSTOM_PURCHASE_CENTS : undefined}
      currency={currency}
      footer="By confirming, you allow Anthropic to charge your card in the amount above."
      onSubmit={onConfirm}
      onCancel={onCancel}
    />
  )
}

function SpendLimitView({
  current,
  currency,
  onConfirm,
  onCancel,
}: {
  current: number | null
  currency: string
  onConfirm: (limitCents: number | null) => void
  onCancel: () => void
}): React.ReactNode {
  const { columns } = useTerminalSize()
  const initial = current !== null ? String(Math.round(current / 100)) : '150'
  const [value, setValue] = useState(initial)
  const [cursorOffset, setCursorOffset] = useState(initial.length)
  // 0: amount input, 1: buttons
  const [focusRow, setFocusRow] = useState(0)
  const buttons = ['set', 'unlimited', 'cancel'] as const
  const [buttonIndex, setButtonIndex] = useState(0)
  const amount = parseFloat(value.replace(/[^0-9.]/g, ''))
  const cents = isNaN(amount) ? 0 : Math.round(amount * 100)

  function activate(): void {
    const button = buttons[buttonIndex]
    if (button === 'set') {
      if (cents <= 0) return
      onConfirm(cents)
    } else if (button === 'unlimited') {
      onConfirm(null)
    } else {
      onCancel()
    }
  }

  function handleKeyDown(e: KeyboardEvent): void {
    if (e.key === 'tab') {
      e.preventDefault()
      setFocusRow(row => (row === 0 ? 1 : 0))
      return
    }
    if (focusRow !== 1) return
    if (e.key === 'up') {
      e.preventDefault()
      setFocusRow(0)
    } else if (e.key === 'down') {
      e.preventDefault()
    } else if (e.key === 'left') {
      e.preventDefault()
      setButtonIndex(index => Math.max(0, index - 1))
    } else if (e.key === 'right') {
      e.preventDefault()
      setButtonIndex(index => Math.min(buttons.length - 1, index + 1))
    } else if (e.key === 'return') {
      e.preventDefault()
      activate()
    }
  }

  const buttonLabels = {
    set: 'Set limit',
    unlimited: 'Set to unlimited',
    cancel: 'Cancel',
  }

  return (
    <Dialog
      title="Set monthly spend limit"
      onCancel={onCancel}
      color="suggestion"
    >
      <Box
        flexDirection="column"
        gap={1}
        tabIndex={0}
        autoFocus
        onKeyDown={handleKeyDown}
      >
        <Text>
          You can set a maximum amount you can spend on usage credits per month.
        </Text>
        <Box
          borderStyle="single"
          borderColor={focusRow === 0 ? 'suggestion' : 'inactive'}
          paddingX={1}
        >
          <Text>{currencySymbol(currency)}</Text>
          <TextInput
            value={value}
            onChange={setValue}
            onSubmit={() => setFocusRow(1)}
            onHistoryDown={() => setFocusRow(1)}
            focus={focusRow === 0}
            showCursor={focusRow === 0}
            columns={columns}
            cursorOffset={cursorOffset}
            onChangeCursorOffset={setCursorOffset}
          />
        </Box>
        <Text dimColor>This spend limit goes into effect immediately.</Text>
        <Box flexDirection="row" gap={2}>
          {buttons.map((button, index) => (
            <Text
              key={button}
              color={
                focusRow === 1 && buttonIndex === index
                  ? 'suggestion'
                  : undefined
              }
            >
              {focusRow === 1 && buttonIndex === index ? figures.pointer : ' '}{' '}
              {buttonLabels[button]}
            </Text>
          ))}
        </Box>
      </Box>
    </Dialog>
  )
}

function AutoReloadView({
  current,
  pm,
  currency,
  onSave,
  onTurnOff,
  onCancel,
}: {
  current: AutoReloadSettings | null | undefined
  pm: PaymentMethod
  currency: string
  onSave: (thresholdCents: number, reloadToCents: number) => void
  onTurnOff: () => void
  onCancel: () => void
}): React.ReactNode {
  const { columns } = useTerminalSize()
  const isOn = current?.enabled === true
  const initialThreshold = current?.threshold_in_minor_units
    ? String(Math.round(current.threshold_in_minor_units / 100))
    : '5'
  const initialReloadTo = current?.reload_to_in_minor_units
    ? String(Math.round(current.reload_to_in_minor_units / 100))
    : '15'
  const [threshold, setThreshold] = useState(initialThreshold)
  const [reloadTo, setReloadTo] = useState(initialReloadTo)
  const [cursorThreshold, setCursorThreshold] = useState(
    initialThreshold.length,
  )
  const [cursorReloadTo, setCursorReloadTo] = useState(initialReloadTo.length)
  // 0: threshold input, 1: reload-to input, 2: buttons
  const [focusRow, setFocusRow] = useState(0)
  const buttons: ('save' | 'off' | 'cancel')[] = isOn
    ? ['save', 'off', 'cancel']
    : ['save', 'cancel']
  const [buttonIndex, setButtonIndex] = useState(0)

  function toCents(input: string): number {
    const amount = parseFloat(input.replace(/[^0-9.]/g, ''))
    return isNaN(amount) || amount <= 0 ? 0 : Math.round(amount * 100)
  }
  const thresholdCents = toCents(threshold)
  const reloadToCents = toCents(reloadTo)
  const error =
    thresholdCents <= 0 || reloadToCents <= 0
      ? 'Enter an amount'
      : reloadToCents <= thresholdCents
        ? 'Reload-to must be above threshold'
        : currency === 'USD' &&
            reloadToCents - thresholdCents < MIN_RELOAD_GAP_CENTS
          ? `Reload must be at least ${formatMinorUnits(MIN_RELOAD_GAP_CENTS, currency, 'whole')} above threshold`
          : ''
  const valid = !error

  function activate(): void {
    const button = buttons[buttonIndex]
    if (button === 'save') {
      if (!valid) return
      onSave(thresholdCents, reloadToCents)
    } else if (button === 'off') {
      onTurnOff()
    } else {
      onCancel()
    }
  }

  const focusUp = () => setFocusRow(row => (row === 0 ? 0 : row - 1))
  const focusDown = () => setFocusRow(row => (row === 2 ? 2 : row + 1))

  function handleKeyDown(e: KeyboardEvent): void {
    if (e.key === 'tab') {
      e.preventDefault()
      if (e.shift) focusUp()
      else focusDown()
      return
    }
    if (focusRow !== 2) return
    if (e.key === 'up') {
      e.preventDefault()
      focusUp()
    } else if (e.key === 'down') {
      e.preventDefault()
    } else if (e.key === 'left') {
      e.preventDefault()
      setButtonIndex(index => Math.max(0, index - 1))
    } else if (e.key === 'right') {
      e.preventDefault()
      setButtonIndex(index => Math.min(buttons.length - 1, index + 1))
    } else if (e.key === 'return') {
      e.preventDefault()
      activate()
    }
  }

  const saveLabel = isOn ? 'Agree and save' : 'Agree and turn on'
  const buttonLabels = { save: saveLabel, off: 'Turn off', cancel: 'Cancel' }

  return (
    <Dialog title="Auto-reload" onCancel={onCancel} color="suggestion">
      <Box
        flexDirection="column"
        gap={1}
        tabIndex={0}
        autoFocus
        onKeyDown={handleKeyDown}
      >
        <Text>
          Automatically buy more usage credits when your balance is low.
          {isOn && <Text color="success"> · Currently on</Text>}
        </Text>
        <Text dimColor>Card on file: {formatCard(pm)}</Text>
        <Box flexDirection="column">
          <Text dimColor>When usage credit balance falls below:</Text>
          <Box
            borderStyle="single"
            borderColor={focusRow === 0 ? 'suggestion' : 'inactive'}
            paddingX={1}
          >
            <Text>{currencySymbol(currency)}</Text>
            <TextInput
              value={threshold}
              onChange={setThreshold}
              onSubmit={() => setFocusRow(1)}
              onHistoryDown={() => setFocusRow(1)}
              focus={focusRow === 0}
              showCursor={focusRow === 0}
              columns={columns}
              cursorOffset={cursorThreshold}
              onChangeCursorOffset={setCursorThreshold}
            />
          </Box>
        </Box>
        <Box flexDirection="column">
          <Text dimColor>Reload balance to:</Text>
          <Box
            borderStyle="single"
            borderColor={focusRow === 1 ? 'suggestion' : 'inactive'}
            paddingX={1}
          >
            <Text>{currencySymbol(currency)}</Text>
            <TextInput
              value={reloadTo}
              onChange={setReloadTo}
              onSubmit={() => setFocusRow(2)}
              onHistoryUp={() => setFocusRow(0)}
              onHistoryDown={() => setFocusRow(2)}
              focus={focusRow === 1}
              showCursor={focusRow === 1}
              columns={columns}
              cursorOffset={cursorReloadTo}
              onChangeCursorOffset={setCursorReloadTo}
            />
          </Box>
        </Box>
        <Text dimColor>
          By selecting Agree, you authorize Anthropic to automatically charge{' '}
          {formatCard(pm)} on a recurring basis whenever your balance reaches
          the threshold, per the Consumer Terms ({CONSUMER_TERMS_URL}). Turn off
          any time here or at {USAGE_SETTINGS_URL}.
        </Text>
        <Box flexDirection="row" gap={2}>
          {buttons.map((button, index) => (
            <Text
              key={button}
              color={
                focusRow === 2 && buttonIndex === index
                  ? 'suggestion'
                  : undefined
              }
            >
              {focusRow === 2 && buttonIndex === index ? figures.pointer : ' '}{' '}
              {buttonLabels[button]}
            </Text>
          ))}
          {error && focusRow === 2 && buttons[buttonIndex] === 'save' && (
            <Text color="error">· {error}</Text>
          )}
        </Box>
      </Box>
    </Dialog>
  )
}

/** A titled amount field that only submits amounts at or above the minimum. */
function AmountInputView({
  title,
  subtitle,
  initial,
  minCents,
  currency,
  footer,
  onSubmit,
  onCancel,
}: {
  title: string
  subtitle: string
  initial: string
  minCents?: number
  currency: string
  footer?: string
  onSubmit: (cents: number) => void
  onCancel: () => void
}): React.ReactNode {
  const { columns } = useTerminalSize()
  const [value, setValue] = useState(initial)
  const [cursorOffset, setCursorOffset] = useState(initial.length)
  const amount = parseFloat(value.replace(/[^0-9.]/g, ''))
  const cents = isNaN(amount) ? 0 : Math.round(amount * 100)
  const tooSmall = minCents !== undefined && cents > 0 && cents < minCents

  function submit(): void {
    if (cents <= 0 || tooSmall) return
    onSubmit(cents)
  }

  return (
    <Dialog title={title} onCancel={onCancel} color="suggestion">
      <Box flexDirection="column" gap={1}>
        <Text dimColor>{subtitle}</Text>
        <Box flexDirection="row" gap={1}>
          <Text>{currencySymbol(currency)}</Text>
          <TextInput
            value={value}
            onChange={setValue}
            onSubmit={submit}
            onExit={onCancel}
            focus
            showCursor
            columns={columns}
            cursorOffset={cursorOffset}
            onChangeCursorOffset={setCursorOffset}
          />
        </Box>
        {footer && <Text dimColor>{footer}</Text>}
        {tooSmall && minCents !== undefined && (
          <Text color="error">
            Minimum is {formatMinorUnits(minCents, currency, 'whole')}
          </Text>
        )}
      </Box>
    </Dialog>
  )
}

/** Polls a purchase that waits on its invoice until it settles. */
function PurchasePollingView({
  purchaseId,
  onSuccess,
  onError,
}: {
  purchaseId: string
  onSuccess: () => void
  onError: (message: string) => void
}): React.ReactNode {
  const attemptsRef = useRef(0)
  const onSuccessRef = useRef(onSuccess)
  onSuccessRef.current = onSuccess
  const onErrorRef = useRef(onError)
  onErrorRef.current = onError

  useEffect(() => {
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    function logResult(status: string): void {
      logEvent('tengu_extra_usage_inline_dialog_buy_result', {
        status:
          status as AnalyticsMetadata_I_VERIFIED_THIS_IS_NOT_CODE_OR_FILEPATHS,
      })
    }
    async function poll(): Promise<void> {
      if (cancelled) return
      const succeed = onSuccessRef.current
      const fail = onErrorRef.current
      attemptsRef.current += 1
      if (attemptsRef.current > MAX_POLL_ATTEMPTS) {
        cancelled = true
        fail('Purchase timed out — check claude.ai/settings/usage')
        return
      }
      try {
        const purchase = await fetchPurchaseStatus(purchaseId)
        if (cancelled) return
        if (purchase.status === 'paid') {
          cancelled = true
          logResult('success')
          succeed()
        } else if (purchase.status === 'failed') {
          cancelled = true
          logResult('failed')
          fail('Payment failed')
        } else if (purchase.status === 'action_needed') {
          cancelled = true
          logResult('3ds_fallback')
          fail(
            `Your card requires additional verification — this purchase was not completed. Try again at ${USAGE_SETTINGS_URL}`,
          )
        } else {
          timer = setTimeout(poll, POLL_INTERVAL_MS)
        }
      } catch (error) {
        if (cancelled) return
        cancelled = true
        if (isExpectedNetworkError(error)) {
          logForDebugging(
            `Purchase status poll failed: ${errorMessage(error)}`,
            { level: 'error' },
          )
        } else {
          logError(error)
        }
        fail('Failed to check purchase status')
      }
    }
    void poll()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [purchaseId])

  return <ProcessingView message="Confirming payment… (may take a few seconds)" />
}

function ProcessingView({ message }: { message: string }): React.ReactNode {
  return (
    <Box flexDirection="row" gap={2} alignItems="center" paddingTop={2}>
      <AnimatedClawd autoplay />
      <Text dimColor>{message}</Text>
    </Box>
  )
}

/** Closes once the celebration animation has played through. */
function SuccessView({
  message,
  onDone,
}: {
  message: string
  onDone: () => void
}): React.ReactNode {
  return (
    <Box flexDirection="row" gap={2} alignItems="center" paddingTop={1}>
      <AnimatedClawd sequence="celebrate" onComplete={onDone} />
      <Box marginTop={1}>
        <Text color="success">{message}</Text>
      </Box>
    </Box>
  )
}

/**
 * Celebrates while `work` runs and reports its result once both the work and
 * the animation are done.
 */
function CelebrationWaitView({
  message,
  work,
  onDone,
}: {
  message: string
  work: Promise<boolean>
  onDone: (ok: boolean) => void
}): React.ReactNode {
  const resultRef = useRef<{ value: boolean } | null>(null)
  const animationDoneRef = useRef(false)
  const unmountedRef = useRef(false)
  const onDoneRef = useRef(onDone)
  onDoneRef.current = onDone

  const settle = useCallback(() => {
    if (unmountedRef.current) return
    if (resultRef.current && animationDoneRef.current) {
      onDoneRef.current(resultRef.current.value)
    }
  }, [])

  useEffect(() => {
    void work
      .then(value => {
        resultRef.current = { value }
        settle()
      })
      .catch(error => {
        logError(error)
        resultRef.current = { value: false }
        settle()
      })
    return () => {
      unmountedRef.current = true
    }
  }, [work, settle])

  return (
    <Box flexDirection="row" gap={2} alignItems="center" paddingTop={1}>
      <AnimatedClawd
        sequence="celebrate"
        onComplete={() => {
          animationDoneRef.current = true
          settle()
        }}
      />
      <Box marginTop={1}>
        <Text dimColor>{message}</Text>
      </Box>
    </Box>
  )
}

function LoadingWaitView({
  message,
  work,
  onDone,
}: {
  message: string
  work: Promise<boolean>
  onDone: (ok: boolean) => void
}): React.ReactNode {
  const onDoneRef = useRef(onDone)
  onDoneRef.current = onDone

  useEffect(() => {
    let cancelled = false
    void work
      .then(value => {
        if (!cancelled) onDoneRef.current(value)
      })
      .catch(error => {
        logError(error)
        if (!cancelled) onDoneRef.current(false)
      })
    return () => {
      cancelled = true
    }
  }, [work])

  return (
    <Box paddingTop={1}>
      <LoadingState message={message} />
    </Box>
  )
}
