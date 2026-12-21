'use client'

import { useState, useEffect, useCallback, type ChangeEvent } from 'react'
import { User, CreditCard, Bell, Shield, Save, Wallet, Trash2, Palette, Loader2, SlidersHorizontal } from 'lucide-react'
import { supabase } from '@/lib/supabase'
import { authedFetch } from '@/lib/api'
import { formatCurrency } from '@/lib/utils'
import { useTheme, THEMES } from '@/lib/theme'
import { useToast } from '@/components/toast'
import { Avatar } from '@/components/avatar'
import { OptionGroup } from '@/components/onboarding'
import {
  EMPTY_ONBOARDING_ANSWERS,
  ENTRY_METHOD_OPTIONS,
  FOCUS_OPTIONS,
  LOSS_RECOVERY_OPTIONS,
  MARKET_OPTIONS,
  hasAnyOnboardingAnswer,
  onboardingAnswersFromRow,
  onboardingAnswersToRow,
  type OnboardingAnswers,
  type OnboardingAnswersRow,
} from '@/lib/onboarding-questionnaire'
import { deleteAvatarByUrl, uploadAvatar, validateAvatarFile } from '@/lib/avatar-upload'
import { PLANS } from '@/lib/plans'
import { subscriptionState, TRIAL_DAYS, type SubscriptionState } from '@/lib/subscription'
import { publicErrorMessage } from '@/lib/errors'

const BASIC_PRICE = PLANS.find(p => p.id === 'basic')?.price ?? 0
const PRO_PRICE = PLANS.find(p => p.id === 'pro')?.price ?? 0

interface Deposit {
  id: string
  amount: number
  type: string
  description: string | null
  created_at: string
}

interface UserProfile {
  full_name: string
  email: string
  avatar_url: string
  timezone: string
  currency: string
  notifications_email: boolean
  notifications_daily: boolean
  notifications_monthly_overview: boolean
}

export default function SettingsPage() {
  const { theme, setTheme } = useTheme()
  const { toast } = useToast()
  const [activeTab, setActiveTab] = useState('profile')
  // Which section most recently saved; a single boolean made both sections
  // flash "Saved!" whenever either one was stored.
  const [saved, setSaved] = useState<'profile' | 'notifications' | 'setup' | null>(null)
  const [savingProfile, setSavingProfile] = useState(false)
  const [uploadingAvatar, setUploadingAvatar] = useState(false)
  const [savingNotifications, setSavingNotifications] = useState(false)
  const [setupAnswers, setSetupAnswers] = useState<OnboardingAnswers>({ ...EMPTY_ONBOARDING_ANSWERS })
  const [savingSetup, setSavingSetup] = useState(false)
  const [setupError, setSetupError] = useState('')
  const [deposits, setDeposits] = useState<Deposit[]>([])
  const [depAmount, setDepAmount] = useState('')
  const [depType, setDepType] = useState('deposit')
  const [depDesc, setDepDesc] = useState('')
  const [depLoading, setDepLoading] = useState(false)
  const [checkoutLoading, setCheckoutLoading] = useState<string | null>(null)
  const [portalLoading, setPortalLoading] = useState(false)
  const [userPlan, setUserPlan] = useState({
    tier: 'free',
    status: 'trial',
    stripeCustomerId: '' as string | null,
    currentPeriodEnd: null as string | null,
    cancelAtPeriodEnd: false,
    // Resolved against the clock, so a period that ended yesterday reads as
    // ended even before the expiry job rewrites the row.
    liveState: 'trial' as SubscriptionState,
  })
  const [userId, setUserId] = useState<string | null>(null)
  const [profile, setProfile] = useState<UserProfile>({
    full_name: '',
    email: '',
    avatar_url: '',
    timezone: 'UTC',
    currency: 'USD',
    notifications_email: true,
    notifications_daily: true,
    notifications_monthly_overview: true,
  })
  const [profileLoading, setProfileLoading] = useState(true)
  const [passwords, setPasswords] = useState({ current: '', new: '', confirm: '' })
  const [passwordLoading, setPasswordLoading] = useState(false)
  const [passwordError, setPasswordError] = useState('')
  const [passwordSuccess, setPasswordSuccess] = useState(false)
  const [deleteLoading, setDeleteLoading] = useState(false)

  const tabs = [
    { id: 'profile', name: 'Profile', icon: User },
    { id: 'balance', name: 'Balance', icon: Wallet },
    { id: 'appearance', name: 'Appearance', icon: Palette },
    { id: 'setup', name: 'Trading setup', icon: SlidersHorizontal },
    { id: 'subscription', name: 'Subscription', icon: CreditCard },
    { id: 'notifications', name: 'Notifications', icon: Bell },
    { id: 'security', name: 'Security', icon: Shield },
  ]

  const fetchData = useCallback(async () => {
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return
    setUserId(user.id)

    const { data: userData } = await supabase
      .from('users')
      .select('*')
      .eq('id', user.id)
      .single()
    if (userData) {
      setProfile({
        full_name: userData.full_name || '',
        email: userData.email || user.email || '',
        timezone: userData.timezone || 'UTC',
        currency: userData.currency || 'USD',
        notifications_email: userData.notifications_email ?? true,
        notifications_daily: userData.notifications_daily ?? true,
        notifications_monthly_overview: userData.notifications_monthly_overview ?? true,
        // Stored on the auth record: no schema change, and it survives a
        // profile row being recreated by the signup route.
        avatar_url: (user.user_metadata?.avatar_url as string | undefined) || '',
      })
      setUserPlan({
        tier: userData.subscription_tier || 'free',
        status: userData.subscription_status || 'trial',
        stripeCustomerId: userData.stripe_customer_id,
        currentPeriodEnd: userData.current_period_end ?? null,
        cancelAtPeriodEnd: userData.cancel_at_period_end === true,
        liveState: subscriptionState(userData),
      })
    } else {
      setProfile(prev => ({ ...prev, email: user.email || '' }))
    }

    const { data: depData } = await supabase
      .from('deposits')
      .select('*')
      .eq('user_id', user.id)
      .order('created_at', { ascending: false })
    setDeposits(depData || [])

    // A database without the onboarding migration still opens Settings; the
    // Trading setup section simply reads as empty.
    const { data: setupData, error: setupLoadError } = await supabase
      .from('onboarding_answers')
      .select('market, entry_method, focus, loss_recovery')
      .eq('user_id', user.id)
      .maybeSingle()
    if (!setupLoadError) {
      setSetupAnswers(onboardingAnswersFromRow((setupData ?? null) as OnboardingAnswersRow | null))
    }
    setProfileLoading(false)
  }, [])

  const handleSaveSetup = async (next: OnboardingAnswers, cleared = false) => {
    if (!userId) return
    setSavingSetup(true)
    setSetupError('')
    const { error } = await supabase
      .from('onboarding_answers')
      .upsert(onboardingAnswersToRow(userId, next), { onConflict: 'user_id' })
    setSavingSetup(false)
    if (error) {
      setSetupError('Could not save your setup. Check your connection and try again.')
      return
    }
    setSetupAnswers(next)
    setSaved('setup')
    setTimeout(() => setSaved(null), 2000)
    if (cleared) toast('Setup answers cleared.')
  }

  useEffect(() => {
    async function load() {
      await fetchData()
    }
    void load()
  }, [fetchData])

  const handleSaveProfile = async () => {
    if (!userId) return
    setSavingProfile(true)

    // `users.timezone` is server-owned since `20261211`: the zone decides when
    // the trading day ends, so `POST /api/rules` is the only writer and the only
    // place that can refuse the move while a day is stopped. Postgres refuses an
    // update that names a column the client may not write, so the time zone has
    // to leave this statement — otherwise saving a name would fail too.
    const { error } = await supabase
      .from('users')
      .update({
        full_name: profile.full_name,
        currency: profile.currency,
      })
      .eq('id', userId)

    if (error) {
      setSavingProfile(false)
      toast(publicErrorMessage(error, 'Could not save your profile. Please try again.'), { tone: 'error' })
      return
    }

    const zoneResponse = await authedFetch('/api/rules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ timezone: profile.timezone }),
    }).catch(() => null)

    setSavingProfile(false)

    if (!zoneResponse) {
      toast('Could not save your time zone. Check your connection and try again.', { tone: 'error' })
      return
    }
    if (!zoneResponse.ok) {
      const payload = (await zoneResponse.json().catch(() => null)) as { error?: string } | null
      toast(payload?.error ?? 'Could not save your time zone. Please try again.', { tone: 'error' })
      return
    }

    setSaved('profile')
    setTimeout(() => setSaved(null), 2000)
  }

  const handleAvatarFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]
    // Clearing the input lets the same file be picked again after an error.
    event.target.value = ''
    if (!file) return

    const invalid = validateAvatarFile(file)
    if (invalid) {
      toast(invalid, { tone: 'error' })
      return
    }
    if (!userId) {
      toast('Sign in again to change your picture.', { tone: 'error' })
      return
    }

    setUploadingAvatar(true)
    try {
      const previous = profile.avatar_url
      const url = await uploadAvatar({ file, userId })
      const { error } = await supabase.auth.updateUser({
        data: { avatar_url: url },
      })
      if (error) throw new Error(error.message)
      setProfile(prev => ({ ...prev, avatar_url: url }))
      await deleteAvatarByUrl(previous, userId)
      toast('Profile picture updated')
    } catch (error) {
      toast(publicErrorMessage(error, 'Could not upload that picture. Try a JPG or PNG under 2 MB.'), {
        tone: 'error',
      })
    } finally {
      setUploadingAvatar(false)
    }
  }

  const handleSaveNotifications = async () => {
    if (!userId) return
    setSavingNotifications(true)
    const { error } = await supabase
      .from('users')
      .update({
        notifications_email: profile.notifications_email,
        notifications_daily: profile.notifications_daily,
        notifications_monthly_overview: profile.notifications_monthly_overview,
      })
      .eq('id', userId)
    setSavingNotifications(false)
    if (error) {
      toast(publicErrorMessage(error, 'Could not save your notification settings. Please try again.'), {
        tone: 'error',
      })
      return
    }
    setSaved('notifications')
    setTimeout(() => setSaved(null), 2000)
  }

  const handleChangePassword = async () => {
    setPasswordError('')
    setPasswordSuccess(false)

    if (!passwords.current || !passwords.new || !passwords.confirm) {
      setPasswordError('All fields are required')
      return
    }
    if (passwords.new.length < 6) {
      setPasswordError('New password must be at least 6 characters')
      return
    }
    if (passwords.new !== passwords.confirm) {
      setPasswordError('New passwords do not match')
      return
    }

    setPasswordLoading(true)

    const { data: { user } } = await supabase.auth.getUser()
    if (!user || !user.email) {
      setPasswordError('Not authenticated')
      setPasswordLoading(false)
      return
    }

    const { error: signInError } = await supabase.auth.signInWithPassword({
      email: user.email,
      password: passwords.current,
    })
    if (signInError) {
      setPasswordError('Current password is incorrect')
      setPasswordLoading(false)
      return
    }

    const { error } = await supabase.auth.updateUser({ password: passwords.new })
    if (error) {
      setPasswordError(publicErrorMessage(error, 'Could not change your password. Please try again.'))
    } else {
      setPasswordSuccess(true)
      setPasswords({ current: '', new: '', confirm: '' })
    }
    setPasswordLoading(false)
  }

  const handleDeleteAccount = async () => {
    if (!confirm('Are you sure you want to delete your account? This cannot be undone.')) return
    if (!confirm('This will permanently delete all your trades, deposits, and account data. Continue?')) return

    // Typing the email is the last line of defence against an accidental click
    // or a stray request destroying the account.
    const confirmation = window.prompt(
      `Type your email (${profile.email}) to confirm permanent deletion:`,
      ''
    )
    if (confirmation === null) return

    setDeleteLoading(true)
    try {
      const { data: { session } } = await supabase.auth.getSession()
      if (!session) {
        toast('You must be signed in to delete your account.', { tone: 'error' })
        return
      }

      const response = await fetch('/api/account/delete', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${session.access_token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ confirmEmail: confirmation.trim() }),
      })
      const result = await response.json()
      if (!response.ok) {
        throw new Error(result.error || 'Failed to delete account')
      }

      await supabase.auth.signOut()
      window.location.href = '/'
    } catch (error: unknown) {
      toast(publicErrorMessage(error, 'Could not delete your account. Please try again.'), { tone: 'error' })
    } finally {
      setDeleteLoading(false)
    }
  }

  const handleAddDeposit = async () => {
    const amount = parseFloat(depAmount)
    if (isNaN(amount) || amount === 0) return
    if (!userId) return
    setDepLoading(true)
    const { error } = await supabase.from('deposits').insert({
      user_id: userId,
      amount: depType === 'withdrawal' ? -Math.abs(amount) : Math.abs(amount),
      type: depType,
      description: depDesc || null,
    })
    if (error) {
      toast(publicErrorMessage(error, 'Could not add that entry. Please try again.'), { tone: 'error' })
      setDepLoading(false)
      return
    }
    setDepAmount('')
    setDepDesc('')
    await fetchData()
    setDepLoading(false)
  }

  const handleDeleteDeposit = async (id: string) => {
    if (!confirm('Delete this deposit/withdrawal?')) return
    await supabase.from('deposits').delete().eq('id', id)
    await fetchData()
  }

  const totalBalance = deposits.reduce((acc, d) => acc + d.amount, 0)

  // The database allows one balance change a calendar month (a restrictive RLS
  // policy on deposits). Mirroring it here only spares the customer a failed
  // save after typing an amount; the policy is what makes the rule true, for
  // this page and the app alike.
  const monthStart = new Date()
  monthStart.setUTCDate(1)
  monthStart.setUTCHours(0, 0, 0, 0)
  const changedThisMonth = deposits.some((d) => new Date(d.created_at) >= monthStart)
  const nextBalanceChange = new Date(
    Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1)
  )

  /** Card renewal through Paddle: the checkout is hosted, so no card data here. */
  const handleCheckout = async (planId: string) => {
    setCheckoutLoading(planId)
    const { data: { user } } = await supabase.auth.getUser()
    if (!user) return
    try {
      const res = await fetch('/api/paddle/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId, userId: user.id, interval: 'month' }),
      })
      const data = await res.json()
      if (data.url) {
        window.location.assign(data.url)
      } else {
        toast(data.error || 'Could not start the card checkout.', { tone: 'error' })
      }
    } catch {
      toast('Could not start the card checkout. Check your connection and try again.', { tone: 'error' })
    }
    setCheckoutLoading(null)
  }

  const handleCancelSubscription = async () => {
    const until = userPlan.currentPeriodEnd
      ? new Date(userPlan.currentPeriodEnd).toLocaleDateString()
      : 'the end of your paid period'
    if (!confirm(`Stop renewing your subscription? You keep full access until ${until}.`)) return
    setPortalLoading(true)
    try {
      const res = await fetch('/api/subscription/cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId }),
      })
      const data = await res.json()
      if (data.success) {
        toast(`Renewal cancelled. You keep access until ${data.accessUntil ? new Date(data.accessUntil).toLocaleDateString() : until}.`, { tone: 'success' })
        fetchData()
      } else {
        toast(data.error || 'Could not cancel the renewal.', { tone: 'error' })
      }
    } catch {
      toast('Could not cancel the renewal. Check your connection and try again.', { tone: 'error' })
    }
    setPortalLoading(false)
  }

  const handleExportData = async () => {
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) {
      toast('You must be signed in to export your data.', { tone: 'error' })
      return
    }

    const response = await fetch('/api/account/export', {
      headers: { Authorization: `Bearer ${session.access_token}` },
    })
    if (!response.ok) {
      const body = await response.json().catch(() => null)
      toast(body?.error || 'Could not export your data.', { tone: 'error' })
      return
    }

    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `mtl-trader-export-${new Date().toISOString().slice(0, 10)}.json`
    link.click()
    URL.revokeObjectURL(url)
  }

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-white">Settings</h1>
        <p className="text-gray-400 text-sm mt-1">Manage your account preferences</p>
      </div>

      <div className="flex flex-col lg:flex-row gap-4 lg:gap-6">
        {/* Tabs: horizontal chips on phones, sidebar on desktop */}
        <div className="lg:w-64">
          <nav className="no-scrollbar -mx-4 flex gap-2 overflow-x-auto px-4 pb-1 lg:mx-0 lg:block lg:space-y-1 lg:overflow-visible lg:rounded-xl lg:border lg:border-border lg:bg-surface lg:p-2 lg:pb-2">
            {tabs.map((tab) => (
              <button
                key={tab.id}
                onClick={() => setActiveTab(tab.id)}
                className={`flex shrink-0 items-center gap-2 whitespace-nowrap rounded-full border px-3.5 py-2 text-sm font-medium transition-colors lg:w-full lg:gap-3 lg:rounded-lg lg:border-0 lg:px-3 ${
                  activeTab === tab.id
                    ? 'border-primary/50 bg-primary/10 text-primary'
                    : 'border-border bg-surface text-gray-400 active:opacity-70 lg:border-0 lg:bg-transparent lg:hover:bg-surface-light lg:hover:text-white'
                }`}
              >
                <tab.icon className="w-4 h-4 lg:w-5 lg:h-5" />
                {tab.name}
              </button>
            ))}
          </nav>
        </div>

        {/* Content */}
        <div className="flex-1">
          {activeTab === 'profile' && (
            <div className="bg-surface border border-border rounded-xl p-6 space-y-6">
              <h2 className="text-lg font-semibold text-white">Profile Settings</h2>
              
              {profileLoading ? (
                <p className="text-gray-400">Loading profile...</p>
              ) : (
                <>
                <div className="flex flex-wrap items-center gap-4">
                  <Avatar
                    email={profile.email}
                    name={profile.full_name}
                    src={profile.avatar_url}
                    size={64}
                  />
                  <div className="min-w-0 flex-1">
                    <label className="block text-sm font-medium text-gray-300 mb-2">Profile picture</label>
                    <div className="flex flex-col gap-2 sm:flex-row">
                      <label
                        className={`shrink-0 cursor-pointer rounded-lg border border-border px-4 py-2 text-center text-white transition-colors hover:border-primary ${
                          uploadingAvatar ? 'pointer-events-none opacity-50' : ''
                        }`}
                      >
                        <input
                          type="file"
                          accept="image/png,image/jpeg,image/webp"
                          className="hidden"
                          onChange={handleAvatarFile}
                          disabled={uploadingAvatar}
                        />
                        {uploadingAvatar ? 'Uploading…' : 'Upload'}
                      </label>
                    </div>
                    <p className="text-xs text-gray-500 mt-1">
                      Upload a photo (2 MB max). Left empty it uses the picture attached to your email, then your initials.
                    </p>
                  </div>
                </div>

                <div className="grid sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-300 mb-2">Full Name</label>
                    <input
                      type="text"
                      value={profile.full_name}
                      onChange={(e) => setProfile(p => ({ ...p, full_name: e.target.value }))}
                      className="w-full bg-background border border-border rounded-lg px-4 py-2 text-white focus:outline-none focus:border-primary transition-colors"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-300 mb-2">Email</label>
                    <input
                      type="email"
                      value={profile.email}
                      disabled
                      className="w-full bg-background border border-border rounded-lg px-4 py-2 text-gray-500 cursor-not-allowed"
                    />
                    <p className="text-xs text-gray-500 mt-1">Email cannot be changed</p>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-300 mb-2">Timezone</label>
                    <select
                      value={profile.timezone}
                      onChange={(e) => setProfile(p => ({ ...p, timezone: e.target.value }))}
                      className="w-full bg-background border border-border rounded-lg px-4 py-2 text-white focus:outline-none focus:border-primary transition-colors"
                    >
                      <option>UTC</option>
                      <option>EST</option>
                      <option>PST</option>
                      <option>GMT</option>
                      <option>CET</option>
                      <option>JST</option>
                      <option>AEST</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-300 mb-2">Currency</label>
                    <select
                      value={profile.currency}
                      onChange={(e) => setProfile(p => ({ ...p, currency: e.target.value }))}
                      className="w-full bg-background border border-border rounded-lg px-4 py-2 text-white focus:outline-none focus:border-primary transition-colors"
                    >
                      <option>USD</option>
                      <option>EUR</option>
                      <option>GBP</option>
                      <option>JPY</option>
                      <option>AUD</option>
                      <option>CAD</option>
                    </select>
                  </div>
                </div>
                </>
              )}

              <button
                onClick={handleSaveProfile}
                disabled={profileLoading || savingProfile}
                className="flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg transition-colors disabled:opacity-50"
              >
                <Save className="w-4 h-4" />
                {saved === 'profile' ? 'Saved!' : savingProfile ? 'Saving…' : 'Save Changes'}
              </button>
            </div>
          )}

          {activeTab === 'balance' && (
            <div className="space-y-6">
              <div className="bg-surface border border-border rounded-xl p-6">
                <h2 className="text-lg font-semibold text-white mb-4">Account Balance</h2>
                <div className="bg-surface-light border border-border rounded-xl p-4 mb-6">
                  <p className="text-sm text-gray-400 mb-1">Total Balance</p>
                  <p className={`text-3xl font-bold ${totalBalance >= 0 ? 'text-success' : 'text-danger'}`}>
                    {formatCurrency(totalBalance)}
                  </p>
                </div>

                <div className="grid sm:grid-cols-4 gap-3 mb-6">
                  <div>
                    <label className="block text-xs text-gray-400 mb-1">Type</label>
                    <select
                      value={depType}
                      onChange={(e) => setDepType(e.target.value)}
                      className="w-full bg-background border border-border rounded-lg px-3 py-2 text-white text-sm focus:outline-none focus:border-primary"
                    >
                      <option value="deposit">Deposit</option>
                      <option value="withdrawal">Withdrawal</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-xs text-gray-400 mb-1">Amount ($)</label>
                    <input
                      type="number"
                      value={depAmount}
                      onChange={(e) => setDepAmount(e.target.value)}
                      placeholder="0.00"
                      className="w-full bg-background border border-border rounded-lg px-3 py-2 text-white text-sm focus:outline-none focus:border-primary"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-gray-400 mb-1">Description</label>
                    <input
                      type="text"
                      value={depDesc}
                      onChange={(e) => setDepDesc(e.target.value)}
                      placeholder="e.g. Initial deposit"
                      className="w-full bg-background border border-border rounded-lg px-3 py-2 text-white text-sm focus:outline-none focus:border-primary"
                    />
                  </div>
                  <div className="flex items-end">
                    <button
                      onClick={handleAddDeposit}
                      disabled={depLoading || !depAmount || changedThisMonth}
                      className="w-full px-4 py-2 bg-primary hover:bg-primary-dark disabled:opacity-50 text-white rounded-lg transition-colors text-sm font-medium"
                    >
                      {depLoading ? 'Adding...' : 'Add'}
                    </button>
                  </div>
                </div>

                <p className="text-xs text-gray-400 mb-4">
                  {changedThisMonth
                    ? `You can change your balance once a month. This month's change is used — the next one opens on ${nextBalanceChange.toLocaleDateString()}.`
                    : "You can change your balance once a month. This month's change is still available."}
                </p>

                {deposits.length > 0 ? (
                  <div className="space-y-2">
                    {deposits.map((d) => (
                      <div key={d.id} className="flex items-center justify-between py-3 px-4 bg-surface-light rounded-lg">
                        <div className="flex items-center gap-3">
                          <div className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold ${d.amount >= 0 ? 'bg-success/20 text-success' : 'bg-danger/20 text-danger'}`}>
                            {d.amount >= 0 ? '+' : '-'}
                          </div>
                          <div>
                            <p className="text-sm text-white font-medium">
                              {d.amount >= 0 ? 'Deposit' : 'Withdrawal'}: {formatCurrency(Math.abs(d.amount))}
                            </p>
                            <p className="text-xs text-gray-500">
                              {d.description || 'No description'} — {new Date(d.created_at).toLocaleDateString()}
                            </p>
                          </div>
                        </div>
                        <button
                          onClick={() => handleDeleteDeposit(d.id)}
                          className="text-gray-500 hover:text-danger transition-colors"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-gray-500 text-sm">No deposits yet. Add your first deposit above.</p>
                )}
              </div>
            </div>
          )}

          {activeTab === 'appearance' && (
            <div className="bg-surface border border-border rounded-xl p-6 space-y-6">
              <h2 className="text-lg font-semibold text-white">Appearance</h2>
              
              <div className="space-y-4">
                <div className="py-4 border-b border-border">
                  <p className="text-sm font-medium text-white">Theme</p>
                  <p className="text-xs text-gray-400">Graphite, paper, or a cool navy blue.</p>
                  <div className="mt-3 grid grid-cols-3 gap-2">
                    {THEMES.map((option) => (
                      <button
                        key={option.id}
                        type="button"
                        onClick={() => setTheme(option.id)}
                        aria-pressed={theme === option.id}
                        className={`rounded-lg border px-3 py-2 text-sm font-medium transition-colors ${
                          theme === option.id
                            ? 'border-primary bg-primary/10 text-primary'
                            : 'border-border bg-surface-light text-gray-400 hover:text-white'
                        }`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
                <p className="text-xs text-gray-500">
                  Current: {THEMES.find((option) => option.id === theme)?.label} theme
                </p>
              </div>
            </div>
          )}

          {activeTab === 'setup' && (
            <div className="bg-surface border border-border rounded-xl p-6 space-y-5">
              <div>
                <h2 className="text-lg font-semibold text-white">Trading setup</h2>
                <p className="mt-1 text-sm leading-relaxed text-gray-400">
                  Your first-login answers shape your desk and first steps. They are private to your account. Change or clear them at any time.
                </p>
              </div>

              <div className="space-y-5">
                <OptionGroup
                  title="What do you trade most?"
                  options={MARKET_OPTIONS}
                  value={setupAnswers.market}
                  onChange={(value) => setSetupAnswers((current) => ({ ...current, market: value }))}
                />
                <OptionGroup
                  title="How do you plan to get trades in?"
                  options={ENTRY_METHOD_OPTIONS}
                  value={setupAnswers.entryMethod}
                  onChange={(value) => setSetupAnswers((current) => ({ ...current, entryMethod: value }))}
                />
                <OptionGroup
                  title="What do you want to fix first?"
                  options={FOCUS_OPTIONS}
                  value={setupAnswers.focus}
                  onChange={(value) => setSetupAnswers((current) => ({ ...current, focus: value }))}
                />
                <OptionGroup
                  title="After a losing trade, what usually happens next?"
                  hint="This helps us point you to the right protection, not judge you."
                  options={LOSS_RECOVERY_OPTIONS}
                  value={setupAnswers.lossRecovery}
                  onChange={(value) => setSetupAnswers((current) => ({ ...current, lossRecovery: value }))}
                />
              </div>

              {setupError && (
                <p role="alert" className="rounded-lg border border-danger/30 bg-danger/10 px-3 py-2 text-sm text-danger">
                  {setupError}
                </p>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void handleSaveSetup(setupAnswers)}
                  disabled={savingSetup}
                  className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-white transition-colors hover:bg-primary-dark disabled:opacity-50"
                >
                  <Save className="w-4 h-4" />
                  {saved === 'setup' ? 'Saved!' : savingSetup ? 'Saving…' : 'Save Changes'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleSaveSetup({ ...EMPTY_ONBOARDING_ANSWERS }, true)}
                  disabled={savingSetup || !hasAnyOnboardingAnswer(setupAnswers)}
                  className="flex items-center gap-2 rounded-lg border border-border px-4 py-2 text-gray-300 transition-colors hover:border-primary hover:text-white disabled:opacity-40"
                >
                  <Trash2 className="w-4 h-4" />
                  Clear my answers
                </button>
              </div>
              <p className="text-xs leading-relaxed text-gray-500">
                Saving or clearing these keeps them out of the first-login sheet on every device. The answers are included in your data export.
              </p>
            </div>
          )}

          {activeTab === 'subscription' && (
            <div className="bg-surface border border-border rounded-xl p-6 space-y-6">
              <h2 className="text-lg font-semibold text-white">Subscription</h2>

              <p className="text-sm text-gray-400">
                Card subscriptions renew monthly and can be started on the{' '}
                <button
                  onClick={() => { window.location.href = '/pricing' }}
                  className="text-primary hover:text-primary-light underline transition-colors"
                >
                  pricing page
                </button>
                .
              </p>

              <div className={`border rounded-xl p-4 ${
                userPlan.tier !== 'free' ? 'bg-surface-light border-primary' : 'bg-surface-light border-border'
              }`}>
                <div className="flex items-center justify-between">
                  <div>
                    <h3 className="font-semibold text-white">
                      {userPlan.liveState === 'trial'
                        ? `${TRIAL_DAYS}-Day Free Trial`
                        : userPlan.tier === 'pro'
                          ? 'Pro Plan'
                          : userPlan.tier === 'basic'
                            ? 'Basic Plan'
                            : 'No active plan'}
                    </h3>
                    <p className="text-sm text-gray-400">
                      {userPlan.liveState === 'trial'
                        ? `Unlimited trades for ${TRIAL_DAYS} days, then 30 a month on Free`
                        : userPlan.liveState === 'active'
                          ? 'Unlimited trades'
                          : 'Free plan — 30 trades a month, with your journal and the prop-firm simulator'}
                    </p>
                  </div>
                  <span className={`px-3 py-1 rounded-full text-sm font-medium ${
                    userPlan.liveState === 'active'
                      ? 'bg-success/20 text-success'
                      : userPlan.liveState === 'trial'
                      ? 'bg-primary/20 text-primary'
                      : 'bg-danger/20 text-danger'
                  }`}>
                    {userPlan.liveState === 'active' ? 'Active' :
                     userPlan.liveState === 'trial' ? 'Trial' :
                     userPlan.liveState === 'cancelled' ? 'Cancelled' : 'Subscription ended'}
                  </span>
                </div>
              </div>

              {(userPlan.liveState === 'expired' || userPlan.liveState === 'cancelled') && (
                <div className="flex flex-col gap-3 rounded-xl border border-danger/30 bg-danger/10 p-4 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <p className="text-sm font-semibold text-danger">Your subscription has ended</p>
                    <p className="mt-1 text-sm text-gray-400">
                      Buy a subscription to keep recording trades and using analytics. Your journal is safe — nothing was deleted.
                    </p>
                  </div>
                  <a
                    href="/pricing"
                    className="shrink-0 rounded-lg bg-primary px-4 py-2 text-center text-sm font-medium text-white transition-colors hover:bg-primary-dark"
                  >
                    Buy a subscription
                  </a>
                </div>
              )}

              {userPlan.tier !== 'free' && userPlan.liveState === 'active' && (
                <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 bg-surface-light border border-border rounded-xl p-4">
                  <p className="text-sm text-gray-400">
                    {userPlan.cancelAtPeriodEnd
                      ? `Renewal cancelled. You keep access until ${userPlan.currentPeriodEnd ? new Date(userPlan.currentPeriodEnd).toLocaleDateString() : 'the end of the paid period'}.`
                      : `Paid through ${userPlan.currentPeriodEnd ? new Date(userPlan.currentPeriodEnd).toLocaleDateString() : 'the end of the current period'}. Renew with a payment before then to keep access.`}
                  </p>
                  {!userPlan.cancelAtPeriodEnd && (
                    <button
                      onClick={handleCancelSubscription}
                      disabled={portalLoading}
                      className="flex items-center justify-center gap-2 px-4 py-2 border border-danger text-danger rounded-lg hover:bg-danger/10 transition-colors disabled:opacity-50"
                    >
                      {portalLoading ? <><Loader2 className="w-4 h-4 animate-spin" /> Loading...</> : 'Stop renewal'}
                    </button>
                  )}
                </div>
              )}

              <div className="grid sm:grid-cols-2 gap-4">
                <div className={`bg-surface-light border rounded-xl p-4 ${
                  userPlan.tier === 'basic' ? 'border-primary' : 'border-border'
                }`}>
                  <h3 className="font-semibold text-white mb-2">Basic Plan</h3>
                  <p className="text-2xl font-bold text-white mb-2">{formatCurrency(BASIC_PRICE)}<span className="text-sm text-gray-400">/mo</span></p>
                  <p className="text-sm text-gray-400 mb-4">Unlimited trades</p>
                  <div className="space-y-2">
                    <button
                      onClick={() => handleCheckout('basic')}
                      disabled={checkoutLoading === 'basic' || (userPlan.tier === 'basic' && !userPlan.cancelAtPeriodEnd)}
                      className="w-full py-2 bg-primary hover:bg-primary-dark text-white rounded-lg transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      {checkoutLoading === 'basic' ? <><Loader2 className="w-4 h-4 animate-spin" /> Loading...</> :
                       userPlan.tier === 'basic' && !userPlan.cancelAtPeriodEnd ? 'Current Plan' :
                       userPlan.tier === 'basic' ? 'Resume with card' : 'Subscribe with card'}
                    </button>
                  </div>
                </div>
                <div className={`bg-surface-light border rounded-xl p-4 ${
                  userPlan.tier === 'pro' ? 'border-primary' : 'border-primary/50'
                }`}>
                  {userPlan.tier !== 'pro' && <div className="text-primary text-xs font-semibold mb-2">MOST POPULAR</div>}
                  <h3 className="font-semibold text-white mb-2">Pro Plan</h3>
                  <p className="text-2xl font-bold text-white mb-2">{formatCurrency(PRO_PRICE)}<span className="text-sm text-gray-400">/mo</span></p>
                  <p className="text-sm text-gray-400 mb-4">Unlimited trades</p>
                  <div className="space-y-2">
                    <button
                      onClick={() => handleCheckout('pro')}
                      disabled={checkoutLoading === 'pro' || (userPlan.tier === 'pro' && !userPlan.cancelAtPeriodEnd)}
                      className="w-full py-2 bg-primary hover:bg-primary-dark text-white rounded-lg transition-colors disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      {checkoutLoading === 'pro' ? <><Loader2 className="w-4 h-4 animate-spin" /> Loading...</> :
                       userPlan.tier === 'pro' && !userPlan.cancelAtPeriodEnd ? 'Current Plan' :
                       userPlan.tier === 'pro' ? 'Resume with card' : 'Subscribe with card'}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}

          {activeTab === 'notifications' && (
            <div className="bg-surface border border-border rounded-xl p-6 space-y-6">
              <h2 className="text-lg font-semibold text-white">Notifications</h2>
              <p className="text-sm text-gray-400">
                Trade alerts are delivered by the mobile app. Open the app, then Account → Alerts to
                turn them on or send a test. The daily recap is a short email that arrives the
                morning after a day with trades. New accounts also get a welcome email, then one
                short guide email a day for the first 7 days.
              </p>
              
              <div className="space-y-4">
                {[
                  { key: 'notifications_email' as const, label: 'Email notifications', description: 'Welcome guide emails and the daily recap. Turn this off to stop all app email' },
                  { key: 'notifications_daily' as const, label: 'Daily recap email', description: 'One email each morning about yesterday\'s trades, the result and the trades still missing a note' },
                  { key: 'notifications_monthly_overview' as const, label: 'Monthly trade overview', description: 'Show my monthly performance overview on the dashboard' },
                ].map((item) => (
                  <div key={item.key} className="flex items-center justify-between py-3 border-b border-border last:border-0">
                    <div>
                      <p className="text-sm font-medium text-white">{item.label}</p>
                      <p className="text-xs text-gray-400">{item.description}</p>
                    </div>
                    <label className="relative inline-flex items-center cursor-pointer">
                      <input
                        type="checkbox"
                        checked={profile[item.key]}
                        onChange={(e) => setProfile(p => ({ ...p, [item.key]: e.target.checked }))}
                        className="sr-only peer"
                      />
                      <div className="w-11 h-6 bg-gray-600 peer-focus:outline-none rounded-full peer peer-checked:after:translate-x-full after:content-[''] after:absolute after:top-[2px] after:left-[2px] after:bg-white after:rounded-full after:h-5 after:w-5 after:transition-all peer-checked:bg-primary"></div>
                    </label>
                  </div>
                ))}
              </div>

              <button
                onClick={handleSaveNotifications}
                disabled={savingNotifications}
                className="flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg transition-colors disabled:opacity-50"
              >
                <Save className="w-4 h-4" />
                {saved === 'notifications' ? 'Saved!' : savingNotifications ? 'Saving…' : 'Save Changes'}
              </button>
            </div>
          )}

          {activeTab === 'security' && (
            <div className="bg-surface border border-border rounded-xl p-6 space-y-6">
              <h2 className="text-lg font-semibold text-white">Security</h2>
              
              <div className="space-y-4">
                {passwordError && (
                  <div className="bg-danger/10 border border-danger/30 text-danger px-4 py-3 rounded-lg text-sm">
                    {passwordError}
                  </div>
                )}
                {passwordSuccess && (
                  <div className="bg-success/10 border border-success/30 text-success px-4 py-3 rounded-lg text-sm">
                    Password updated successfully
                  </div>
                )}
                <div>
                  <label className="block text-sm font-medium text-gray-300 mb-2">Current Password</label>
                  <input
                    type="password"
                    value={passwords.current}
                    onChange={(e) => setPasswords(p => ({ ...p, current: e.target.value }))}
                    className="w-full bg-background border border-border rounded-lg px-4 py-2 text-white focus:outline-none focus:border-primary transition-colors"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-300 mb-2">New Password</label>
                  <input
                    type="password"
                    value={passwords.new}
                    onChange={(e) => setPasswords(p => ({ ...p, new: e.target.value }))}
                    className="w-full bg-background border border-border rounded-lg px-4 py-2 text-white focus:outline-none focus:border-primary transition-colors"
                  />
                </div>
                <div>
                  <label className="block text-sm font-medium text-gray-300 mb-2">Confirm New Password</label>
                  <input
                    type="password"
                    value={passwords.confirm}
                    onChange={(e) => setPasswords(p => ({ ...p, confirm: e.target.value }))}
                    className="w-full bg-background border border-border rounded-lg px-4 py-2 text-white focus:outline-none focus:border-primary transition-colors"
                  />
                </div>
                <button
                  onClick={handleChangePassword}
                  disabled={passwordLoading}
                  className="flex items-center gap-2 px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg transition-colors disabled:opacity-50"
                >
                  {passwordLoading ? <><Loader2 className="w-4 h-4 animate-spin" /> Updating...</> : <><Save className="w-4 h-4" /> Update Password</>}
                </button>
              </div>

              <div className="pt-4 border-t border-border">
                <h3 className="text-sm font-medium text-white mb-2">Your data</h3>
                <p className="text-sm text-gray-400 mb-4">Download every trade, deposit, payment record, AI review and setup answer we hold for you.</p>
                <button
                  onClick={handleExportData}
                  className="flex items-center gap-2 px-4 py-2 border border-border text-gray-300 rounded-lg hover:text-white hover:border-primary transition-colors"
                >
                  <Save className="w-4 h-4" /> Export my data (JSON)
                </button>
              </div>

              <div className="pt-4 border-t border-border">
                <h3 className="text-sm font-medium text-danger mb-2">Danger Zone</h3>
                <p className="text-sm text-gray-400 mb-4">Permanently delete your account and all data</p>
                <button
                  onClick={handleDeleteAccount}
                  disabled={deleteLoading}
                  className="flex items-center gap-2 px-4 py-2 border border-danger text-danger rounded-lg hover:bg-danger/10 transition-colors disabled:opacity-50"
                >
                  {deleteLoading ? <><Loader2 className="w-4 h-4 animate-spin" /> Deleting...</> : 'Delete Account'}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
