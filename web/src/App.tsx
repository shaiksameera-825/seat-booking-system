import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ArrowRight,
  Calendar,
  CheckCircle2,
  Clock,
  LayoutGrid,
  List,
  Lock,
  LogOut,
  MapPin,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Ticket,
  User as UserIcon,
  X,
  XCircle,
} from 'lucide-react';
import {
  api,
  ApiError,
  type BookingItem,
  type EventItem,
  type HoldItem,
  type ReconciliationReport,
  type User,
} from './api';

type Tab = 'browse' | 'my-bookings';
type AvailabilityFilter = 'all' | 'open' | 'soldout';
type ViewMode = 'cards' | 'table';

interface Banner {
  type: 'success' | 'error' | 'info';
  message: string;
}

function getCountdown(expiresAtIso: string, nowMs: number, totalTtlSec: number) {
  const remainingMs = Math.max(0, new Date(expiresAtIso).getTime() - nowMs);
  const diffSec = Math.floor(remainingMs / 1000);
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  const pct = totalTtlSec > 0 ? Math.min(100, (diffSec / totalTtlSec) * 100) : 0;
  return {
    label: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`,
    expired: diffSec <= 0,
    pct,
  };
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/);
  if (parts.length >= 2) return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

function getOrCreateHoldIdempotencyKey(holdId: string): string {
  const storageKey = `seatlock:idem:${holdId}`;
  const existing = sessionStorage.getItem(storageKey);
  if (existing) return existing;
  const created =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? `confirm-${holdId}-${crypto.randomUUID()}`
      : `confirm-${holdId}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  sessionStorage.setItem(storageKey, created);
  return created;
}

export function App() {
  const [user, setUser] = useState<User | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [holdTtlSeconds, setHoldTtlSeconds] = useState(120);
  const [activeTab, setActiveTab] = useState<Tab>('browse');

  const [events, setEvents] = useState<EventItem[]>([]);
  const [holds, setHolds] = useState<HoldItem[]>([]);
  const [bookings, setBookings] = useState<BookingItem[]>([]);
  const [reconciliations, setReconciliations] = useState<Record<string, ReconciliationReport>>({});

  const [searchQuery, setSearchQuery] = useState('');
  const [availabilityFilter, setAvailabilityFilter] = useState<AvailabilityFilter>('all');
  const [viewMode, setViewMode] = useState<ViewMode>('cards');
  const [seatInputs, setSeatInputs] = useState<Record<string, number>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [banner, setBanner] = useState<Banner | null>(null);
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Auth form state
  const [authMode, setAuthMode] = useState<'login' | 'signup'>('login');
  const [authName, setAuthName] = useState('');
  const [authEmail, setAuthEmail] = useState('');
  const [authPassword, setAuthPassword] = useState('');

  // Create event form state
  const [evName, setEvName] = useState('');
  const [evCapacity, setEvCapacity] = useState('25');
  const [evVenue, setEvVenue] = useState('');
  const [evStartsAt, setEvStartsAt] = useState('');
  const [evDescription, setEvDescription] = useState('');

  const showError = useCallback((err: unknown) => {
    if (err instanceof ApiError) {
      setBanner({ type: 'error', message: err.message });
    } else if (err instanceof Error) {
      setBanner({ type: 'error', message: err.message });
    } else {
      setBanner({ type: 'error', message: 'Something went wrong.' });
    }
  }, []);

  const refreshAll = useCallback(async () => {
    if (!user) return;
    try {
      const [evRes, myRes] = await Promise.all([api.listEvents(), api.myBookings()]);
      setEvents(evRes.events);
      setHoldTtlSeconds(evRes.holdTtlSeconds);
      setHolds(myRes.holds);
      setBookings(myRes.bookings);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        setUser(null);
      }
    }
  }, [user]);

  useEffect(() => {
    api
      .me()
      .then((res) => {
        setUser(res.user);
        setHoldTtlSeconds(res.holdTtlSeconds);
      })
      .catch(() => {
        setUser(null);
      })
      .finally(() => setAuthLoading(false));
  }, []);

  useEffect(() => {
    if (!user) return;
    refreshAll();
    const poll = setInterval(refreshAll, 3000);
    return () => clearInterval(poll);
  }, [user, refreshAll]);

  useEffect(() => {
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);

  const activeHolds = useMemo(() => holds.filter((h) => h.status === 'ACTIVE'), [holds]);
  const pastHolds = useMemo(() => holds.filter((h) => h.status !== 'ACTIVE'), [holds]);
  const confirmedBookings = useMemo(
    () => bookings.filter((b) => b.status === 'CONFIRMED'),
    [bookings]
  );
  const cancelledBookings = useMemo(
    () => bookings.filter((b) => b.status === 'CANCELLED'),
    [bookings]
  );

  const filteredEvents = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return events.filter((ev) => {
      if (availabilityFilter === 'open' && ev.availableSeats <= 0) return false;
      if (availabilityFilter === 'soldout' && ev.availableSeats > 0) return false;
      if (!q) return true;
      return (
        ev.name.toLowerCase().includes(q) ||
        ev.venue.toLowerCase().includes(q) ||
        ev.organizerName.toLowerCase().includes(q)
      );
    });
  }, [events, searchQuery, availabilityFilter]);

  const totalOpenSeats = useMemo(
    () => events.reduce((acc, ev) => acc + ev.availableSeats, 0),
    [events]
  );

  async function handleAuthSubmit(e: React.FormEvent) {
    e.preventDefault();
    setBanner(null);
    setBusyKey('auth');
    try {
      const res =
        authMode === 'signup'
          ? await api.signup({ name: authName, email: authEmail, password: authPassword })
          : await api.login({ email: authEmail, password: authPassword });
      setUser(res.user);
      setAuthPassword('');
      setBanner({
        type: 'success',
        message: authMode === 'signup' ? `Welcome to SeatLock, ${res.user.name}.` : `Welcome back, ${res.user.name}.`,
      });
    } catch (err) {
      showError(err);
    } finally {
      setBusyKey(null);
    }
  }

  async function handleLogout() {
    await api.logout().catch(() => undefined);
    setUser(null);
    setEvents([]);
    setHolds([]);
    setBookings([]);
    setBanner(null);
  }

  async function handleCreateEvent(e: React.FormEvent) {
    e.preventDefault();
    setBusyKey('create-event');
    setBanner(null);
    try {
      const res = await api.createEvent({
        name: evName,
        capacity: Number(evCapacity),
        venue: evVenue,
        startsAt: evStartsAt ? new Date(evStartsAt).toISOString() : null,
        description: evDescription,
      });
      setEvName('');
      setEvCapacity('25');
      setEvVenue('');
      setEvStartsAt('');
      setEvDescription('');
      setShowCreateModal(false);
      setBanner({
        type: 'success',
        message: `Published "${res.event.name}" with ${res.event.capacity} seats.`,
      });
      await refreshAll();
    } catch (err) {
      showError(err);
    } finally {
      setBusyKey(null);
    }
  }

  async function handlePlaceHold(event: EventItem) {
    const seats = seatInputs[event.id] ?? 1;
    setBusyKey(`hold:${event.id}`);
    setBanner(null);
    try {
      const res = await api.placeHold(event.id, seats);
      setBanner({
        type: 'info',
        message: `Reserved ${res.hold.seats} seat(s) for "${event.name}". Confirm within ${Math.round(holdTtlSeconds / 60)} min before the hold expires.`,
      });
      await refreshAll();
    } catch (err) {
      showError(err);
      await refreshAll();
    } finally {
      setBusyKey(null);
    }
  }

  async function handleConfirmHold(holdId: string, explicitKey?: string) {
    const idempotencyKey = explicitKey ?? getOrCreateHoldIdempotencyKey(holdId);
    setBusyKey(`confirm:${holdId}`);
    setBanner(null);
    try {
      const res = await api.confirmHold(holdId, idempotencyKey);
      setBanner({
        type: 'success',
        message: res.idempotentReplay
          ? `Idempotent replay: returned existing booking #${res.booking.id.slice(0, 8)} — no duplicate created.`
          : `Ticket confirmed (#${res.booking.id.slice(0, 8)}) for ${res.booking.seats} seat(s).`,
      });
      await refreshAll();
    } catch (err) {
      showError(err);
      await refreshAll();
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCancelHold(holdId: string) {
    setBusyKey(`cancel-hold:${holdId}`);
    setBanner(null);
    try {
      const res = await api.cancelHold(holdId);
      setBanner({
        type: 'info',
        message: `Released ${res.hold.seats} seat(s) back to "${res.event.name}".`,
      });
      await refreshAll();
    } catch (err) {
      showError(err);
      await refreshAll();
    } finally {
      setBusyKey(null);
    }
  }

  async function handleCancelBooking(bookingId: string) {
    setBusyKey(`cancel-booking:${bookingId}`);
    setBanner(null);
    try {
      const res = await api.cancelBooking(bookingId);
      setBanner({
        type: 'info',
        message: `Cancelled booking and returned ${res.booking.seats} seat(s) to "${res.event.name}".`,
      });
      await refreshAll();
    } catch (err) {
      showError(err);
      await refreshAll();
    } finally {
      setBusyKey(null);
    }
  }

  async function handleReconcile(eventId: string) {
    if (reconciliations[eventId]) {
      setReconciliations((prev) => {
        const next = { ...prev };
        delete next[eventId];
        return next;
      });
      return;
    }
    setBusyKey(`reconcile:${eventId}`);
    try {
      const res = await api.reconcileEvent(eventId);
      setReconciliations((prev) => ({ ...prev, [eventId]: res.reconciliation }));
    } catch (err) {
      showError(err);
    } finally {
      setBusyKey(null);
    }
  }

  if (authLoading) {
    return (
      <div className="auth-viewport">
        <div className="hero-stat-box" style={{ background: '#fff', color: '#0f172a' }}>
          Loading SeatLock...
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="auth-viewport">
        <div className="auth-card">
          <aside className="auth-showcase">
            <div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 11 }}>
                <div className="brand-mark">
                  <Ticket size={18} />
                </div>
                <div>
                  <div className="brand-title">SeatLock</div>
                  <div className="brand-sub">Live Event Ticketing</div>
                </div>
              </div>

              <h2>Book concerts, buses, and workshops with confidence.</h2>
              <p>
                Reserve seats with live countdown holds, confirm your tickets instantly, and see
                real-time seat availability down to the very last seat.
              </p>

              <div className="showcase-list">
                <div className="showcase-item">
                  <Lock size={16} style={{ color: '#60a5fa', flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <strong>No double-booking</strong> — seats are locked fairly at the database
                    level even during a rush.
                  </div>
                </div>
                <div className="showcase-item">
                  <Clock size={16} style={{ color: '#fbbf24', flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <strong>Short-lived seat holds</strong> — hold seats for{' '}
                    {Math.round(holdTtlSeconds / 60)} minutes while you confirm, or release them
                    automatically.
                  </div>
                </div>
                <div className="showcase-item">
                  <ShieldCheck size={16} style={{ color: '#2dd4bf', flexShrink: 0, marginTop: 2 }} />
                  <div>
                    <strong>Safe retries</strong> — confirming twice never charges or books your
                    seats twice.
                  </div>
                </div>
              </div>
            </div>

            <div style={{ fontSize: '0.78rem', color: '#94a3b8' }}>
              Sign in or create an account to browse live events and manage your bookings.
            </div>
          </aside>

          <section className="auth-form-pane">
            <div className="auth-tabs">
              <button
                type="button"
                className={authMode === 'login' ? 'active' : ''}
                onClick={() => {
                  setAuthMode('login');
                  setBanner(null);
                }}
              >
                Sign In
              </button>
              <button
                type="button"
                className={authMode === 'signup' ? 'active' : ''}
                onClick={() => {
                  setAuthMode('signup');
                  setBanner(null);
                }}
              >
                Create Account
              </button>
            </div>

            {banner && (
              <div className={`alert alert-${banner.type}`}>
                <span>{banner.message}</span>
              </div>
            )}

            <form onSubmit={handleAuthSubmit}>
              {authMode === 'signup' && (
                <div className="field">
                  <label htmlFor="auth-name">Full name</label>
                  <input
                    id="auth-name"
                    className="input"
                    required
                    minLength={2}
                    placeholder="Alex Rivera"
                    value={authName}
                    onChange={(e) => setAuthName(e.target.value)}
                  />
                </div>
              )}

              <div className="field">
                <label htmlFor="auth-email">Email address</label>
                <input
                  id="auth-email"
                  type="email"
                  className="input"
                  required
                  placeholder="alex@example.com"
                  value={authEmail}
                  onChange={(e) => setAuthEmail(e.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor="auth-password">Password</label>
                <input
                  id="auth-password"
                  type="password"
                  className="input"
                  required
                  minLength={6}
                  placeholder="Minimum 6 characters"
                  value={authPassword}
                  onChange={(e) => setAuthPassword(e.target.value)}
                />
              </div>

              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: '100%', marginTop: 8 }}
                disabled={busyKey === 'auth'}
              >
                {busyKey === 'auth'
                  ? 'Please wait...'
                  : authMode === 'signup'
                    ? 'Create Account'
                    : 'Sign In'}
                <ArrowRight size={15} />
              </button>
            </form>
          </section>
        </div>
      </div>
    );
  }

  return (
    <div>
      <header className="site-header">
        <div className="site-header-inner">
          <div className="brand-row">
            <button
              type="button"
              className="brand-link"
              onClick={() => setActiveTab('browse')}
            >
              <div className="brand-mark">
                <Ticket size={18} />
              </div>
              <div>
                <div className="brand-title">SeatLock</div>
                <div className="brand-sub">Event Booking &amp; Passes</div>
              </div>
            </button>

            <nav className="header-nav" aria-label="Main navigation">
              <button
                type="button"
                className={`nav-btn ${activeTab === 'browse' ? 'active' : ''}`}
                onClick={() => setActiveTab('browse')}
              >
                Explore Events
                <span className="nav-pill-count tabular">{events.length}</span>
              </button>
              <button
                type="button"
                className={`nav-btn ${activeTab === 'my-bookings' ? 'active' : ''}`}
                onClick={() => setActiveTab('my-bookings')}
              >
                My Bookings
                <span className="nav-pill-count tabular">
                  {activeHolds.length + confirmedBookings.length}
                </span>
              </button>
            </nav>
          </div>

          <div className="header-right">
            <button
              type="button"
              className="btn btn-white btn-sm"
              onClick={() => setShowCreateModal(true)}
            >
              <Plus size={15} />
              Host an Event
            </button>

            <div className="user-pill">
              <div className="user-avatar">{getInitials(user.name)}</div>
              <span className="user-label">{user.name}</span>
              <button
                type="button"
                className="logout-btn"
                onClick={handleLogout}
                title="Sign out"
                aria-label="Sign out"
              >
                <LogOut size={13} />
              </button>
            </div>
          </div>
        </div>
      </header>

      <section className="hero-band">
        <div className="hero-inner">
          <div className="hero-copy">
            <h1>
              {activeTab === 'browse'
                ? 'Reserve seats for upcoming events'
                : 'Your active holds & confirmed tickets'}
            </h1>
            <p>
              {activeTab === 'browse'
                ? `Browse live seat counts across concerts, coaches, and workshops. Holds lock your seats for ${holdTtlSeconds} seconds while you confirm.`
                : 'Confirm pending holds before the countdown ends, test idempotent confirmation retries, or cancel bookings to return seats.'}
            </p>
          </div>

          <div className="hero-stats tabular">
            <div className="hero-stat-box">
              <div className="hero-stat-val">{events.length}</div>
              <div className="hero-stat-lbl">Live Events</div>
            </div>
            <div className="hero-stat-box">
              <div className="hero-stat-val" style={{ color: '#5eead4' }}>
                {totalOpenSeats}
              </div>
              <div className="hero-stat-lbl">Seats Available</div>
            </div>
            <div className="hero-stat-box">
              <div className="hero-stat-val" style={{ color: '#fcd34d' }}>
                {activeHolds.length}
              </div>
              <div className="hero-stat-lbl">Your Active Holds</div>
            </div>
            <div className="hero-stat-box">
              <div className="hero-stat-val" style={{ color: '#93c5fd' }}>
                {confirmedBookings.length}
              </div>
              <div className="hero-stat-lbl">Your Bookings</div>
            </div>
          </div>
        </div>
      </section>

      <main className="page-container">
        {banner && (
          <div className={`alert alert-${banner.type}`}>
            <span>{banner.message}</span>
            <button
              type="button"
              className="btn btn-outline icon-btn"
              onClick={() => setBanner(null)}
              aria-label="Dismiss"
            >
              <X size={14} />
            </button>
          </div>
        )}

        {activeHolds.length > 0 && activeTab === 'browse' && (
          <div className="hold-banner">
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <Clock size={17} style={{ color: 'var(--amber)' }} />
              <span style={{ fontSize: '0.9rem' }}>
                <strong>
                  {activeHolds.length} active hold{activeHolds.length > 1 ? 's' : ''}
                </strong>{' '}
                — {activeHolds[0].eventName ?? 'Event'} ({activeHolds[0].seats} seat
                {activeHolds[0].seats > 1 ? 's' : ''},{' '}
                <strong className="tabular">
                  {getCountdown(activeHolds[0].expiresAt, nowMs, holdTtlSeconds).label}
                </strong>{' '}
                left)
              </span>
            </div>
            <div className="controls-row">
              <button
                type="button"
                className="btn btn-teal btn-sm"
                disabled={busyKey === `confirm:${activeHolds[0].id}`}
                onClick={() => handleConfirmHold(activeHolds[0].id)}
              >
                <CheckCircle2 size={14} />
                Confirm Booking
              </button>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={() => setActiveTab('my-bookings')}
              >
                View My Bookings
              </button>
            </div>
          </div>
        )}

        {activeTab === 'browse' ? (
          <>
            <div className="filter-bar">
              <div className="filter-left">
                <div className="search-wrap">
                  <Search size={15} />
                  <input
                    className="input"
                    placeholder="Search events, venues, or organizers..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                  />
                </div>

                <div className="segmented-pills">
                  <button
                    type="button"
                    className={availabilityFilter === 'all' ? 'active' : ''}
                    onClick={() => setAvailabilityFilter('all')}
                  >
                    All Events
                  </button>
                  <button
                    type="button"
                    className={availabilityFilter === 'open' ? 'active' : ''}
                    onClick={() => setAvailabilityFilter('open')}
                  >
                    Seats Available
                  </button>
                  <button
                    type="button"
                    className={availabilityFilter === 'soldout' ? 'active' : ''}
                    onClick={() => setAvailabilityFilter('soldout')}
                  >
                    Sold Out
                  </button>
                </div>
              </div>

              <div className="controls-row">
                <button type="button" className="btn btn-outline btn-sm" onClick={refreshAll}>
                  <RefreshCw size={14} />
                  Refresh
                </button>
                <div className="segmented-pills" aria-label="Layout toggle">
                  <button
                    type="button"
                    className={viewMode === 'cards' ? 'active' : ''}
                    onClick={() => setViewMode('cards')}
                    title="Card Grid"
                  >
                    <LayoutGrid size={14} />
                  </button>
                  <button
                    type="button"
                    className={viewMode === 'table' ? 'active' : ''}
                    onClick={() => setViewMode('table')}
                    title="Table View"
                  >
                    <List size={14} />
                  </button>
                </div>
              </div>
            </div>

            {filteredEvents.length === 0 ? (
              <div className="empty-state">
                <p style={{ margin: '0 0 14px' }}>
                  {events.length === 0
                    ? 'No events listed yet. Host the first event to get started.'
                    : 'No events match your current search or filter.'}
                </p>
                {events.length === 0 && (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setShowCreateModal(true)}
                  >
                    <Plus size={15} />
                    Host an Event
                  </button>
                )}
              </div>
            ) : viewMode === 'table' ? (
              <div className="table-wrap">
                <table className="data-table tabular">
                  <thead>
                    <tr>
                      <th>Event</th>
                      <th>Venue &amp; Date</th>
                      <th>Capacity</th>
                      <th>Available</th>
                      <th>Held</th>
                      <th>Booked</th>
                      <th>Reserve Seats</th>
                      <th>Reconcile</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredEvents.map((ev) => {
                      const seatsWanted = seatInputs[ev.id] ?? 1;
                      const recon = reconciliations[ev.id];
                      return (
                        <React.Fragment key={ev.id}>
                          <tr>
                            <td>
                              <strong>{ev.name}</strong>
                              <div style={{ fontSize: '0.76rem', color: 'var(--text-muted)' }}>
                                Hosted by {ev.organizerName}
                              </div>
                            </td>
                            <td style={{ fontSize: '0.8rem', color: 'var(--text-muted)' }}>
                              <div>{ev.venue || '—'}</div>
                              <div>{ev.startsAt ? new Date(ev.startsAt).toLocaleString() : ''}</div>
                            </td>
                            <td>{ev.capacity}</td>
                            <td>
                              <span
                                className={`badge ${
                                  ev.availableSeats > 0 ? 'badge-teal' : 'badge-muted'
                                }`}
                              >
                                {ev.availableSeats}
                              </span>
                            </td>
                            <td style={{ color: 'var(--amber)' }}>{ev.heldSeats}</td>
                            <td style={{ color: 'var(--primary)' }}>{ev.bookedSeats}</td>
                            <td>
                              <div className="controls-row">
                                <input
                                  type="number"
                                  min={1}
                                  max={ev.capacity}
                                  className="input"
                                  style={{ width: 66, padding: '6px 8px' }}
                                  value={seatsWanted}
                                  onChange={(e) =>
                                    setSeatInputs((prev) => ({
                                      ...prev,
                                      [ev.id]: Math.max(1, Number(e.target.value) || 1),
                                    }))
                                  }
                                  aria-label={`Seats for ${ev.name}`}
                                />
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  disabled={ev.availableSeats <= 0 || busyKey === `hold:${ev.id}`}
                                  onClick={() => handlePlaceHold(ev)}
                                >
                                  Hold
                                </button>
                              </div>
                            </td>
                            <td>
                              <button
                                type="button"
                                className="btn btn-outline btn-sm"
                                disabled={busyKey === `reconcile:${ev.id}`}
                                onClick={() => handleReconcile(ev.id)}
                              >
                                <ShieldCheck size={14} />
                                Verify
                              </button>
                            </td>
                          </tr>
                          {recon && (
                            <tr>
                              <td colSpan={8} style={{ background: 'var(--teal-bg)' }}>
                                <strong>{recon.reconciled ? 'RECONCILED' : 'MISMATCH'}:</strong>{' '}
                                {recon.availableSeats} available + {recon.ledgerActiveHolds} active
                                holds + {recon.ledgerConfirmedBookings} confirmed ={' '}
                                {recon.capacity} capacity
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="events-grid">
                {filteredEvents.map((ev) => {
                  const bookedPct = (ev.bookedSeats / ev.capacity) * 100;
                  const heldPct = (ev.heldSeats / ev.capacity) * 100;
                  const seatsWanted = seatInputs[ev.id] ?? 1;
                  const recon = reconciliations[ev.id];

                  return (
                    <article key={ev.id} className="event-card">
                      <div
                        className={`event-banner-strip ${ev.availableSeats <= 0 ? 'is-soldout' : ''}`}
                      />
                      <div className="event-body">
                        <div>
                          <div className="event-top">
                            <h2 className="event-title">{ev.name}</h2>
                            <span
                              className={`badge tabular ${
                                ev.availableSeats > 0 ? 'badge-teal' : 'badge-muted'
                              }`}
                            >
                              {ev.availableSeats > 0 ? `${ev.availableSeats} left` : 'Sold out'}
                            </span>
                          </div>

                          <div className="event-meta">
                            <span>
                              <UserIcon size={12} /> {ev.organizerName}
                            </span>
                            {ev.venue && (
                              <span>
                                <MapPin size={12} /> {ev.venue}
                              </span>
                            )}
                            {ev.startsAt && (
                              <span>
                                <Calendar size={12} /> {new Date(ev.startsAt).toLocaleString()}
                              </span>
                            )}
                          </div>

                          {ev.description && <p className="event-desc">{ev.description}</p>}
                        </div>

                        <div className="capacity-panel">
                          <div className="bar-track" title="Booked (blue) and Held (amber)">
                            <div className="bar-booked" style={{ width: `${bookedPct}%` }} />
                            <div className="bar-held" style={{ width: `${heldPct}%` }} />
                          </div>
                          <div className="capacity-nums tabular">
                            <div>
                              <strong style={{ color: 'var(--teal)' }}>{ev.availableSeats}</strong>
                              <span>Available</span>
                            </div>
                            <div>
                              <strong style={{ color: 'var(--amber)' }}>{ev.heldSeats}</strong>
                              <span>Held</span>
                            </div>
                            <div>
                              <strong style={{ color: 'var(--primary)' }}>{ev.bookedSeats}</strong>
                              <span>Booked</span>
                            </div>
                            <div>
                              <strong>{ev.capacity}</strong>
                              <span>Capacity</span>
                            </div>
                          </div>
                        </div>

                        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                          <div className="controls-row">
                            <div className="stepper">
                              <button
                                type="button"
                                aria-label="Decrease seats"
                                disabled={seatsWanted <= 1}
                                onClick={() =>
                                  setSeatInputs((prev) => ({
                                    ...prev,
                                    [ev.id]: Math.max(1, seatsWanted - 1),
                                  }))
                                }
                              >
                                -
                              </button>
                              <input
                                type="number"
                                min={1}
                                max={ev.capacity}
                                className="tabular"
                                value={seatsWanted}
                                onChange={(e) =>
                                  setSeatInputs((prev) => ({
                                    ...prev,
                                    [ev.id]: Math.max(1, Number(e.target.value) || 1),
                                  }))
                                }
                                aria-label={`Seats for ${ev.name}`}
                              />
                              <button
                                type="button"
                                aria-label="Increase seats"
                                disabled={seatsWanted >= ev.capacity}
                                onClick={() =>
                                  setSeatInputs((prev) => ({
                                    ...prev,
                                    [ev.id]: Math.min(ev.capacity, seatsWanted + 1),
                                  }))
                                }
                              >
                                +
                              </button>
                            </div>

                            <button
                              type="button"
                              className="btn btn-primary"
                              style={{ flex: 1 }}
                              disabled={ev.availableSeats <= 0 || busyKey === `hold:${ev.id}`}
                              onClick={() => handlePlaceHold(ev)}
                            >
                              <Clock size={14} />
                              {busyKey === `hold:${ev.id}`
                                ? 'Reserving...'
                                : `Hold ${seatsWanted} Seat${seatsWanted > 1 ? 's' : ''}`}
                            </button>

                            <button
                              type="button"
                              className="btn btn-outline btn-sm"
                              disabled={busyKey === `reconcile:${ev.id}`}
                              onClick={() => handleReconcile(ev.id)}
                              title="Verify database seat reconciliation"
                            >
                              <ShieldCheck size={15} />
                            </button>
                          </div>

                          {recon && (
                            <div
                              className={`audit-box tabular ${recon.reconciled ? '' : 'audit-fail'}`}
                            >
                              <div
                                style={{
                                  display: 'flex',
                                  justifyContent: 'space-between',
                                  marginBottom: 2,
                                }}
                              >
                                <strong>Inventory Reconciliation</strong>
                                <strong>{recon.reconciled ? 'VERIFIED' : 'MISMATCH'}</strong>
                              </div>
                              <span>
                                {recon.availableSeats} avail + {recon.ledgerActiveHolds} held +{' '}
                                {recon.ledgerConfirmedBookings} booked = {recon.capacity} total
                              </span>
                            </div>
                          )}
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <div>
            <section className="section-block">
              <div className="section-header">
                <h3>Active Seat Holds ({activeHolds.length})</h3>
                <button type="button" className="btn btn-outline btn-sm" onClick={refreshAll}>
                  <RefreshCw size={14} />
                  Refresh
                </button>
              </div>

              {activeHolds.length === 0 ? (
                <div className="empty-state">
                  No active holds right now. Reserve seats from Explore Events to hold them for{' '}
                  {holdTtlSeconds} seconds.
                </div>
              ) : (
                <div className="tickets-grid">
                  {activeHolds.map((hold) => {
                    const countdown = getCountdown(hold.expiresAt, nowMs, holdTtlSeconds);
                    return (
                      <div key={hold.id} className="ticket-card is-hold">
                        <div>
                          <div
                            style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}
                          >
                            <strong>{hold.eventName ?? hold.eventId}</strong>
                            <span className="badge badge-amber tabular">
                              <Clock size={12} />
                              {countdown.expired ? 'Releasing...' : `TTL ${countdown.label}`}
                            </span>
                          </div>
                          <div
                            style={{ fontSize: '0.83rem', color: 'var(--text-muted)', marginTop: 5 }}
                          >
                            {hold.seats} seat{hold.seats > 1 ? 's' : ''} held · Hold{' '}
                            <span className="mono">{hold.id.slice(0, 8)}</span>
                          </div>
                          <div className="ttl-progress">
                            <div
                              className="ttl-progress-fill"
                              style={{ width: `${countdown.pct}%` }}
                            />
                          </div>
                        </div>

                        <div className="controls-row">
                          <button
                            type="button"
                            className="btn btn-teal btn-sm"
                            disabled={busyKey === `confirm:${hold.id}`}
                            onClick={() => handleConfirmHold(hold.id)}
                          >
                            <CheckCircle2 size={14} />
                            {busyKey === `confirm:${hold.id}`
                              ? 'Confirming...'
                              : 'Confirm Booking'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            disabled={busyKey === `cancel-hold:${hold.id}`}
                            onClick={() => handleCancelHold(hold.id)}
                          >
                            <XCircle size={14} />
                            Cancel Hold
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>

            <section className="section-block">
              <div className="section-header">
                <h3>Confirmed Bookings ({confirmedBookings.length})</h3>
              </div>

              {confirmedBookings.length === 0 ? (
                <div className="empty-state">No confirmed bookings yet.</div>
              ) : (
                <div className="tickets-grid">
                  {confirmedBookings.map((booking) => (
                    <div key={booking.id} className="ticket-card is-confirmed">
                      <div>
                        <div
                          style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}
                        >
                          <strong>{booking.eventName ?? booking.eventId}</strong>
                          <span className="badge badge-teal">
                            <CheckCircle2 size={12} />
                            Confirmed
                          </span>
                        </div>
                        <div
                          style={{ fontSize: '0.82rem', color: 'var(--text-muted)', marginTop: 5 }}
                        >
                          {booking.seats} seat{booking.seats > 1 ? 's' : ''} · Booking{' '}
                          <span className="mono">{booking.id.slice(0, 8)}</span> · Key{' '}
                          <span className="mono">{booking.idempotencyKey.slice(0, 18)}...</span>
                        </div>
                      </div>

                      <div className="controls-row">
                        <button
                          type="button"
                          className="btn btn-outline btn-sm"
                          disabled={busyKey === `confirm:${booking.holdId}`}
                          onClick={() => handleConfirmHold(booking.holdId, booking.idempotencyKey)}
                          title="Replay confirm with the same Idempotency-Key"
                        >
                          <RotateCcw size={14} />
                          Retry Confirm
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={busyKey === `cancel-booking:${booking.id}`}
                          onClick={() => handleCancelBooking(booking.id)}
                        >
                          <XCircle size={14} />
                          Cancel Booking
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {(pastHolds.length > 0 || cancelledBookings.length > 0) && (
              <section className="section-block">
                <div className="section-header">
                  <h3>Past Activity</h3>
                </div>
                <div className="tickets-grid">
                  {cancelledBookings.map((b) => (
                    <div key={b.id} className="ticket-card">
                      <div>
                        <strong>{b.eventName ?? b.eventId}</strong>{' '}
                        <span className="badge badge-muted" style={{ marginLeft: 8 }}>
                          Booking Cancelled
                        </span>
                        <div
                          style={{ fontSize: '0.81rem', color: 'var(--text-muted)', marginTop: 4 }}
                        >
                          {b.seats} seat(s) returned · {new Date(b.createdAt).toLocaleString()}
                        </div>
                      </div>
                    </div>
                  ))}
                  {pastHolds
                    .filter((h) => h.status !== 'CONFIRMED')
                    .map((h) => (
                      <div key={h.id} className="ticket-card">
                        <div>
                          <strong>{h.eventName ?? h.eventId}</strong>{' '}
                          <span className="badge badge-muted" style={{ marginLeft: 8 }}>
                            Hold {h.status}
                          </span>
                          <div
                            style={{ fontSize: '0.81rem', color: 'var(--text-muted)', marginTop: 4 }}
                          >
                            {h.seats} seat(s) released · {new Date(h.updatedAt).toLocaleString()}
                          </div>
                        </div>
                      </div>
                    ))}
                </div>
              </section>
            )}
          </div>
        )}
      </main>

      {showCreateModal && (
        <div className="modal-backdrop" onClick={() => setShowCreateModal(false)}>
          <div className="modal-panel" onClick={(e) => e.stopPropagation()}>
            <div className="section-header" style={{ marginBottom: 18 }}>
              <h3>Host a Limited-Capacity Event</h3>
              <button
                type="button"
                className="btn btn-outline icon-btn"
                onClick={() => setShowCreateModal(false)}
                aria-label="Close modal"
              >
                <X size={14} />
              </button>
            </div>
            <form onSubmit={handleCreateEvent}>
              <div className="field">
                <label htmlFor="ev-name">Event name</label>
                <input
                  id="ev-name"
                  className="input"
                  required
                  minLength={2}
                  placeholder="Acoustic Rooftop Concert"
                  value={evName}
                  onChange={(e) => setEvName(e.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor="ev-capacity">Total seat capacity</label>
                <input
                  id="ev-capacity"
                  type="number"
                  min={1}
                  max={1000000}
                  className="input"
                  required
                  value={evCapacity}
                  onChange={(e) => setEvCapacity(e.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor="ev-venue">Venue or route (optional)</label>
                <input
                  id="ev-venue"
                  className="input"
                  placeholder="Main Hall / Route 42 Express"
                  value={evVenue}
                  onChange={(e) => setEvVenue(e.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor="ev-starts">Start date &amp; time (optional)</label>
                <input
                  id="ev-starts"
                  type="datetime-local"
                  className="input"
                  value={evStartsAt}
                  onChange={(e) => setEvStartsAt(e.target.value)}
                />
              </div>

              <div className="field">
                <label htmlFor="ev-desc">Description (optional)</label>
                <textarea
                  id="ev-desc"
                  className="input"
                  rows={2}
                  placeholder="Doors open 30 minutes prior."
                  value={evDescription}
                  onChange={(e) => setEvDescription(e.target.value)}
                />
              </div>

              <div className="controls-row" style={{ justifyContent: 'flex-end', marginTop: 18 }}>
                <button
                  type="button"
                  className="btn btn-outline"
                  onClick={() => setShowCreateModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={busyKey === 'create-event'}
                >
                  {busyKey === 'create-event' ? 'Publishing...' : 'Publish Event'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
