import { useEffect, useState } from 'react'
import {
  Alert,
  Box,
  Button,
  Card,
  CardContent,
  CardHeader,
  Container,
  Divider,
  LinearProgress,
  Stack,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  TextField,
  Typography,
} from '@mui/material'
import { Link as RouterLink, useSearchParams } from 'react-router-dom'
import { Plan, Subscription, UsageSummary, Wallet } from '../../../shared/src/index.js'
import { useAuth } from '../app/useAuth'
import { getUsage, getWallet, getSubscription, getSubscriptionPlans, setSubscriptionRenewal, startSubscription, startTopUp } from '../lib/api'

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`

const USAGE_LABELS: Record<string, string> = {
  inbound_minute: 'Inbound minutes',
  outbound_minute: 'Outbound minutes',
  did_rental: 'DID rental',
  stt: 'Transcription (STT)',
  llm: 'Extraction (LLM)',
  tts: 'Speech (TTS)',
}

export function BillingUsagePage() {
  const { user, authRequired } = useAuth()
  const [searchParams] = useSearchParams()
  const isAdmin =
    !authRequired || user?.role === 'admin' || user?.role === 'owner'
  const verified = user?.emailVerified !== false
  const checkoutStatus = searchParams.get('status')

  const [wallet, setWallet] = useState<Wallet | null>(null)
  const [summary, setSummary] = useState<UsageSummary | null>(null)
  const [amount, setAmount] = useState('20')
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [toppingUp, setToppingUp] = useState(false)

  const [subscription, setSubscription] = useState<Subscription | null>(null)
  const [plans, setPlans] = useState<Plan[]>([])
  const [changing, setChanging] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const periodEnd = subscription?.currentPeriodEnd
    ? new Date(subscription.currentPeriodEnd).toLocaleString()
    : 'the end of this billing period'

  async function changeRenewal(renew: boolean) {
    setChanging(true)
    setError(null)
    try {
      const result = await setSubscriptionRenewal(renew)
      setSubscription(result.subscription)
      setConfirmCancel(false)
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setChanging(false)
    }
  }

  async function subscribe(planId: string) {
    setChanging(true)
    setError(null)
    try {
      const { checkoutUrl } = await startSubscription(planId)
      window.location.assign(checkoutUrl)
    } catch (reason) {
      setChanging(false)
      setError((reason as Error).message)
    }
  }

  async function load() {
    setLoading(true)
    try {
      const [walletResult, usageResult, subscriptionResult, catalog] = await Promise.all([
        getWallet(),
        getUsage(),
        getSubscription(),
        getSubscriptionPlans(),
      ])
      setSubscription(subscriptionResult.subscription)
      setPlans(catalog.plans)
      setWallet(walletResult.wallet)
      setSummary(usageResult.summary)
    } catch (reason) {
      setError((reason as Error).message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
  }, [])

  async function handleTopUp() {
    setError(null)
    setToppingUp(true)
    try {
      const cents = Math.round(Number(amount) * 100)
      const { checkoutUrl } = await startTopUp(cents)
      // Stripe Checkout (or the fake provider's URL) — send the browser to pay.
      window.location.assign(checkoutUrl)
    } catch (reason) {
      setError((reason as Error).message)
      setToppingUp(false)
    }
  }

  return (
    <Container maxWidth="md" sx={{ py: 4 }}>
      <Stack spacing={3}>
        <Box>
          <Typography variant="h4" fontWeight={700}>
            Billing &amp; usage
          </Typography>
          <Typography color="text.secondary">
            Manage your subscription, wallet and monthly usage.
          </Typography>
        </Box>

        {error && <Alert severity="error">{error}</Alert>}
        {checkoutStatus === 'success' && (
          <Alert
            severity="success"
            action={
              <Button component={RouterLink} to="/onboarding" color="inherit">
                Continue setup
              </Button>
            }
          >
            Checkout submitted. Refresh billing to see the confirmed payment status.
          </Alert>
        )}
        {checkoutStatus === 'cancel' && (
          <Alert severity="info">Checkout was canceled.</Alert>
        )}
        {loading && <LinearProgress />}

        {isAdmin && subscription && (
          <Card>
            <CardHeader title="Monthly subscription" />
            <CardContent>
              <Stack spacing={2} alignItems="flex-start">
                {subscription.status === 'none' || subscription.status === 'canceled' ? (
                  <>
                    {subscription.status === 'canceled' && <Alert severity="info">Your subscription has ended.</Alert>}
                    {plans.map(plan => (
                      <Box key={plan.id}>
                        <Typography>{plan.name} · {money(plan.priceCents)}/month before tax</Typography>
                        <Typography color="text.secondary">{plan.maxDids} {plan.maxDids === 1 ? 'number' : 'numbers'} · {plan.includedMinutes} minutes per month</Typography>
                        <Button disabled={!verified || changing} onClick={() => void subscribe(plan.id)}>Continue to checkout</Button>
                      </Box>
                    ))}
                    {!verified && <Alert severity="info">Verify your email before subscribing.</Alert>}
                  </>
                ) : subscription.cancelAtPeriodEnd ? (
                  <>
                    <Alert severity="info">Cancellation scheduled for {periodEnd}. Your subscription will not renew.</Alert>
                    <Button disabled={changing} onClick={() => void changeRenewal(true)}>Resume renewal</Button>
                  </>
                ) : (
                  <>
                    <Typography>Subscription status: {subscription.status.replace('_', ' ')}</Typography>
                    {confirmCancel ? (
                      <>
                        <Alert severity="warning">Stop recurring subscription renewals at {periodEnd}? Review your assigned numbers before confirming.</Alert>
                        <Stack direction="row" spacing={1}>
                          <Button disabled={changing} onClick={() => setConfirmCancel(false)}>Keep subscription</Button>
                          <Button color="error" disabled={changing} onClick={() => void changeRenewal(false)}>Confirm cancellation</Button>
                        </Stack>
                      </>
                    ) : <Button onClick={() => setConfirmCancel(true)}>Cancel subscription</Button>}
                  </>
                )}
              </Stack>
            </CardContent>
          </Card>
        )}

        {wallet && (
          <Card>
            <CardHeader title="Wallet" />
            <CardContent>
              <Stack
                direction={{ xs: 'column', sm: 'row' }}
                spacing={4}
                divider={<Divider orientation="vertical" flexItem />}
              >
                <Metric label="Balance" value={money(wallet.balanceCents)} big />
                <Metric label="Credited" value={money(wallet.creditCents)} />
                <Metric label="Used" value={money(wallet.billedCents)} />
                {!!wallet.reservedCents && (
                  <Metric label="Held for inbound calls" value={money(wallet.reservedCents)} />
                )}
              </Stack>
              {wallet.balanceCents <= 0 && !subscription?.usable && (
                <Alert severity="warning" sx={{ mt: 2 }}>
                  Balance exhausted — add funds to keep provisioning and placing
                  calls.
                </Alert>
              )}
              {isAdmin && (
                <Stack spacing={2} sx={{ mt: 3 }}>
                  {!verified && (
                    <Alert severity="warning">
                      Verify your email address before adding funds.
                    </Alert>
                  )}
                  <Stack direction="row" spacing={2} alignItems="center">
                    <TextField
                      label="Amount (USD)"
                      size="small"
                      type="number"
                      value={amount}
                      onChange={event => setAmount(event.target.value)}
                      sx={{ width: 160 }}
                    />
                    <Button
                      variant="contained"
                      onClick={() => void handleTopUp()}
                      disabled={!verified || toppingUp || Number(amount) < 5}
                    >
                      {toppingUp ? 'Redirecting…' : 'Add funds'}
                    </Button>
                  </Stack>
                </Stack>
              )}
            </CardContent>
          </Card>
        )}

        {summary?.inboundAllowance && (
          <Card>
            <CardHeader title="Inbound allowance" subheader={`Current subscription period ends ${new Date(summary.inboundAllowance.periodEnd).toLocaleDateString()}`} />
            <CardContent>
              <Stack spacing={1}>
                <Typography>
                  {(summary.inboundAllowance.usedIncludedSeconds / 60).toFixed(2)} of{' '}
                  {summary.inboundAllowance.includedSeconds / 60} included minutes used
                </Typography>
                {!!summary.inboundAllowance.heldIncludedSeconds && (
                  <Typography color="text.secondary">
                    {(summary.inboundAllowance.heldIncludedSeconds / 60).toFixed(2)} minutes held for inbound calls
                  </Typography>
                )}
              </Stack>
              {summary.inboundAllowance.numbers.length > 0 && (
                <Table size="small" aria-label="Inbound usage by number">
                  <TableHead>
                    <TableRow>
                      <TableCell>Number</TableCell>
                      <TableCell align="right">Call minutes</TableCell>
                      <TableCell align="right">Wallet charged</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {summary.inboundAllowance.numbers.map(number => (
                      <TableRow key={number.number}>
                        <TableCell>{number.number}</TableCell>
                        <TableCell align="right">{(number.recordedSeconds / 60).toFixed(2)}</TableCell>
                        <TableCell align="right">{money(number.billedCents)}</TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              )}
            </CardContent>
          </Card>
        )}

        {summary && (
          <Card>
            <CardHeader
              title={`Usage — ${summary.month}`}
              subheader="Carrier/AI cost vs. what you're charged."
            />
            <CardContent>
              {summary.lines.length === 0 ? (
                <Typography color="text.secondary">
                  No usage recorded yet this month.
                </Typography>
              ) : (
                <Table size="small">
                  <TableHead>
                    <TableRow>
                      <TableCell>Item</TableCell>
                      <TableCell align="right">Qty</TableCell>
                      <TableCell align="right">Carrier cost</TableCell>
                      <TableCell align="right">Charged</TableCell>
                    </TableRow>
                  </TableHead>
                  <TableBody>
                    {summary.lines.map(line => (
                      <TableRow key={line.type}>
                        <TableCell>
                          {USAGE_LABELS[line.type] ?? line.type}
                        </TableCell>
                        <TableCell align="right">
                          {Math.round(line.quantity * 100) / 100}
                        </TableCell>
                        <TableCell align="right">
                          {money(line.carrierCents)}
                        </TableCell>
                        <TableCell align="right">
                          {money(line.billedCents)}
                        </TableCell>
                      </TableRow>
                    ))}
                    <TableRow>
                      <TableCell sx={{ fontWeight: 700 }}>Total</TableCell>
                      <TableCell />
                      <TableCell align="right" sx={{ fontWeight: 700 }}>
                        {money(summary.totalCarrierCents)}
                      </TableCell>
                      <TableCell align="right" sx={{ fontWeight: 700 }}>
                        {money(summary.totalBilledCents)}
                      </TableCell>
                    </TableRow>
                  </TableBody>
                </Table>
              )}
              <Typography
                variant="body2"
                color="text.secondary"
                sx={{ mt: 2 }}
              >
                Plan: up to {summary.limits.maxDids} DID(s),{' '}
                {summary.limits.maxConcurrentCalls} concurrent calls,{' '}
                {summary.limits.includedMinutes} included minutes ·{' '}
                {(summary.limits.markupBps / 10000).toFixed(2)}× markup.
              </Typography>
            </CardContent>
          </Card>
        )}
      </Stack>
    </Container>
  )
}

function Metric({
  label,
  value,
  big,
}: {
  label: string
  value: string
  big?: boolean
}) {
  return (
    <Box>
      <Typography variant="body2" color="text.secondary">
        {label}
      </Typography>
      <Typography variant={big ? 'h4' : 'h6'} fontWeight={700}>
        {value}
      </Typography>
    </Box>
  )
}
