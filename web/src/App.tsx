import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  CheckCircle2,
  Clock,
  LogOut,
  MapPin,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Ticket,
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

interface Banner {
  type: 'success' | 'error' | 'info';
  message: string;
}

function formatCountdown(expiresAtIso: string, nowMs: number): { label: string; expired: boolean } {
  const diffSec = Math.max(0, Math.floor((new Date(expiresAtIso).getTime() - nowMs) / 1000));
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  return {
    label: `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`,
    expired: diffSec <= 0,
  };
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
        message: authMode === 'signup' ? `Welcome, ${res.user.name}!` : `Signed in as ${res.user.email}.`,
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
        message: `Created "${res.event.name}" with ${res.event.capacity} seats.`,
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
        message: `Held ${res.hold.seats} seat(s) for "${event.name}". Confirm within ${Math.round(holdTtlSeconds / 60 * 10) / 10} min in My Bookings.`,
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
          ? `Idempotent replay: returned existing booking ${res.booking.id.slice(0, 8)} (${res.booking.seats} seat(s)) — no duplicate created.`
          : `Confirmed booking ${res.booking.id.slice(0, 8)} for ${res.booking.seats} seat(s)!`,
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
        message: `Cancelled hold and returned ${res.hold.seats} seat(s) to "${res.event.name}".`,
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
      <div className="app-shell">
        <div className="card" style={{ maxWidth: 400, margin: '80px auto', textAlign: 'center' }}>
          Loading SeatLock...
        </div>
      </div>
    );
  }

  if (!user) {
    return (
      <div className="app-shell">
        <div className="auth-wrap">
          <div className="auth-header">
            <div className="brand-icon" style={{ margin: '0 auto' }}>
              <Ticket size={22} />
            </div>
            <h2>SeatLock</h2>
            <p>Limited-capacity event booking with strict database seat guarantees</p>
          </div>

          {banner && (
            <div className={`alert alert-${banner.type}`}>
              <span>{banner.message}</span>
            </div>
          )}

          <div className="card">
            <div className="tabs" style={{ width: '100%', marginBottom: 18 }}>
              <button
                type="button"
                className={`tab-btn ${authMode === 'login' ? 'active' : ''}`}
                style={{ flex: 1, justifyContent: 'center' }}
                onClick={() => {
                  setAuthMode('login');
                  setBanner(null);
                }}
              >
                Log In
              </button>
              <button
                type="button"
                className={`tab-btn ${authMode === 'signup' ? 'active' : ''}`}
                style={{ flex: 1, justifyContent: 'center' }}
                onClick={() => {
                  setAuthMode('signup');
                  setBanner(null);
                }}
              >
                Sign Up
              </button>
            </div>

            <form onSubmit={handleAuthSubmit}>
              {authMode === 'signup' && (
                <div className="form-group">
                  <label htmlFor="auth-name">Full Name</label>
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

              <div className="form-group">
                <label htmlFor="auth-email">Email</label>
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

              <div className="form-group">
                <label htmlFor="auth-password">Password</label>
                <input
                  id="auth-password"
                  type="password"
                  className="input"
                  required
                  minLength={6}
                  placeholder="At least 6 characters"
                  value={authPassword}
                  onChange={(e) => setAuthPassword(e.target.value)}
                />
              </div>

              <button
                type="submit"
                className="btn btn-primary"
                style={{ width: '100%' }}
                disabled={busyKey === 'auth'}
              >
                {busyKey === 'auth'
                  ? 'Please wait...'
                  : authMode === 'signup'
                    ? 'Create Account'
                    : 'Log In'}
              </button>
            </form>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="brand">
          <div className="brand-icon">
            <Ticket size={20} />
          </div>
          <div>
            <h1>SeatLock</h1>
            <p>Hold TTL: {holdTtlSeconds}s · PostgreSQL transactional inventory</p>
          </div>
        </div>

        <div className="nav-actions">
          <div className="tabs">
            <button
              type="button"
              className={`tab-btn ${activeTab === 'browse' ? 'active' : ''}`}
              onClick={() => setActiveTab('browse')}
            >
              Browse Events
              <span className="badge-count">{events.length}</span>
            </button>
            <button
              type="button"
              className={`tab-btn ${activeTab === 'my-bookings' ? 'active' : ''}`}
              onClick={() => setActiveTab('my-bookings')}
            >
              My Bookings
              <span className="badge-count">{activeHolds.length + confirmedBookings.length}</span>
            </button>
          </div>

          <button type="button" className="btn btn-primary" onClick={() => setShowCreateModal(true)}>
            <Plus size={16} />
            Create Event
          </button>

          <div className="user-pill">
            <span>{user.name}</span>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={handleLogout}
              title="Sign out"
            >
              <LogOut size={14} />
            </button>
          </div>
        </div>
      </header>

      {banner && (
        <div className={`alert alert-${banner.type}`}>
          <span>{banner.message}</span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => setBanner(null)}
            aria-label="Dismiss"
          >
            <X size={14} />
          </button>
        </div>
      )}

      {activeTab === 'browse' ? (
        <section>
          <div className="section-header">
            <div>
              <h2>Live Events</h2>
              <span className="muted" style={{ fontSize: '0.85rem' }}>
                Available = Capacity − Active Holds − Confirmed Bookings
              </span>
            </div>
            <button type="button" className="btn btn-ghost btn-sm" onClick={refreshAll}>
              <RefreshCw size={14} />
              Refresh
            </button>
          </div>

          {events.length === 0 ? (
            <div className="card" style={{ textAlign: 'center', padding: 40 }}>
              <p className="muted" style={{ marginBottom: 16 }}>
                No events yet. Create the first limited-capacity event!
              </p>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setShowCreateModal(true)}
              >
                <Plus size={16} />
                Create Event
              </button>
            </div>
          ) : (
            <div className="grid-events">
              {events.map((ev) => {
                const bookedPct = (ev.bookedSeats / ev.capacity) * 100;
                const heldPct = (ev.heldSeats / ev.capacity) * 100;
                const seatsWanted = seatInputs[ev.id] ?? 1;
                const recon = reconciliations[ev.id];

                return (
                  <article key={ev.id} className="card event-card">
                    <div>
                      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 10 }}>
                        <h3 className="event-title">{ev.name}</h3>
                        <span
                          className={`pill ${
                            ev.availableSeats > 0 ? 'pill-confirmed' : 'pill-cancelled'
                          }`}
                        >
                          {ev.availableSeats > 0 ? `${ev.availableSeats} left` : 'Sold out'}
                        </span>
                      </div>

                      <div className="event-meta">
                        <span>By {ev.organizerName}</span>
                        {ev.venue && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <MapPin size={12} /> {ev.venue}
                          </span>
                        )}
                        {ev.startsAt && (
                          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                            <Calendar size={12} /> {new Date(ev.startsAt).toLocaleString()}
                          </span>
                        )}
                      </div>

                      {ev.description && <p className="event-desc">{ev.description}</p>}
                    </div>

                    <div>
                      <div className="meter" title="Booked (green) + Held (amber)">
                        <div className="meter-booked" style={{ width: `${bookedPct}%` }} />
                        <div className="meter-held" style={{ width: `${heldPct}%` }} />
                      </div>

                      <div className="stats-row">
                        <div className="stat-box">
                          <div className="stat-value" style={{ color: '#6ee7b7' }}>
                            {ev.availableSeats}
                          </div>
                          <div className="stat-label">Available</div>
                        </div>
                        <div className="stat-box">
                          <div className="stat-value" style={{ color: '#fcd34d' }}>
                            {ev.heldSeats}
                          </div>
                          <div className="stat-label">Held</div>
                        </div>
                        <div className="stat-box">
                          <div className="stat-value" style={{ color: '#a5b4fc' }}>
                            {ev.bookedSeats}
                          </div>
                          <div className="stat-label">Booked</div>
                        </div>
                        <div className="stat-box">
                          <div className="stat-value">{ev.capacity}</div>
                          <div className="stat-label">Capacity</div>
                        </div>
                      </div>
                    </div>

                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div className="hold-controls">
                        <input
                          type="number"
                          min={1}
                          max={ev.capacity}
                          className="input seat-input"
                          value={seatsWanted}
                          onChange={(e) =>
                            setSeatInputs((prev) => ({
                              ...prev,
                              [ev.id]: Math.max(1, Number(e.target.value) || 1),
                            }))
                          }
                          aria-label={`Seats to hold for ${ev.name}`}
                        />
                        <button
                          type="button"
                          className="btn btn-primary"
                          style={{ flex: 1 }}
                          disabled={ev.availableSeats <= 0 || busyKey === `hold:${ev.id}`}
                          onClick={() => handlePlaceHold(ev)}
                        >
                          <Clock size={15} />
                          {busyKey === `hold:${ev.id}`
                            ? 'Holding...'
                            : `Hold ${seatsWanted} Seat${seatsWanted > 1 ? 's' : ''}`}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost btn-sm"
                          disabled={busyKey === `reconcile:${ev.id}`}
                          onClick={() => handleReconcile(ev.id)}
                          title="Verify database ledger reconciliation (G5)"
                        >
                          <ShieldCheck size={15} />
                        </button>
                      </div>

                      {recon && (
                        <div className="reconcile-box">
                          <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                            <strong>Ledger Audit (G5)</strong>
                            <span style={{ color: recon.reconciled ? '#6ee7b7' : '#fda4af' }}>
                              {recon.reconciled ? 'RECONCILED' : 'MISMATCH'}
                            </span>
                          </div>
                          <span className="muted">
                            {recon.availableSeats} avail + {recon.ledgerActiveHolds} held +{' '}
                            {recon.ledgerConfirmedBookings} booked = {recon.capacity} cap
                          </span>
                        </div>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          )}
        </section>
      ) : (
        <section className="list-stack" style={{ gap: 24 }}>
          <div>
            <div className="section-header">
              <h2>Active Holds ({activeHolds.length})</h2>
              <button type="button" className="btn btn-ghost btn-sm" onClick={refreshAll}>
                <RefreshCw size={14} />
                Refresh
              </button>
            </div>
            {activeHolds.length === 0 ? (
              <div className="card muted">No active holds. Place a hold from Browse Events.</div>
            ) : (
              <div className="list-stack">
                {activeHolds.map((hold) => {
                  const countdown = formatCountdown(hold.expiresAt, nowMs);
                  return (
                    <div key={hold.id} className="card item-row">
                      <div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                          <strong>{hold.eventName ?? hold.eventId}</strong>
                          <span className="pill pill-active">
                            <Clock size={12} />
                            {countdown.expired ? 'Expiring...' : `TTL ${countdown.label}`}
                          </span>
                        </div>
                        <div className="muted" style={{ fontSize: '0.85rem', marginTop: 4 }}>
                          {hold.seats} seat(s) · Hold <span className="mono">{hold.id.slice(0, 8)}</span>
                        </div>
                      </div>
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn-emerald btn-sm"
                          disabled={busyKey === `confirm:${hold.id}`}
                          onClick={() => handleConfirmHold(hold.id)}
                        >
                          <CheckCircle2 size={14} />
                          {busyKey === `confirm:${hold.id}` ? 'Confirming...' : 'Confirm Booking'}
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger-ghost btn-sm"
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
          </div>

          <div>
            <div className="section-header">
              <h2>Confirmed Bookings ({confirmedBookings.length})</h2>
            </div>
            {confirmedBookings.length === 0 ? (
              <div className="card muted">No confirmed bookings yet.</div>
            ) : (
              <div className="list-stack">
                {confirmedBookings.map((booking) => (
                  <div key={booking.id} className="card item-row">
                    <div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                        <strong>{booking.eventName ?? booking.eventId}</strong>
                        <span className="pill pill-confirmed">
                          <CheckCircle2 size={12} />
                          CONFIRMED
                        </span>
                      </div>
                      <div className="muted" style={{ fontSize: '0.84rem', marginTop: 4 }}>
                        {booking.seats} seat(s) · Booking{' '}
                        <span className="mono">{booking.id.slice(0, 8)}</span> · Key{' '}
                        <span className="mono">{booking.idempotencyKey.slice(0, 22)}...</span>
                      </div>
                    </div>
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={busyKey === `confirm:${booking.holdId}`}
                        onClick={() => handleConfirmHold(booking.holdId, booking.idempotencyKey)}
                        title="Replay the exact same confirm request to verify idempotency (G3)"
                      >
                        <RotateCcw size={14} />
                        Test Idempotent Retry
                      </button>
                      <button
                        type="button"
                        className="btn btn-danger-ghost btn-sm"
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
          </div>

          {(pastHolds.length > 0 || cancelledBookings.length > 0) && (
            <div>
              <div className="section-header">
                <h2>History</h2>
              </div>
              <div className="list-stack">
                {cancelledBookings.map((b) => (
                  <div key={b.id} className="card item-row">
                    <div>
                      <strong>{b.eventName ?? b.eventId}</strong>{' '}
                      <span className="pill pill-cancelled">BOOKING CANCELLED</span>
                      <div className="muted" style={{ fontSize: '0.82rem', marginTop: 4 }}>
                        {b.seats} seat(s) returned · {new Date(b.createdAt).toLocaleString()}
                      </div>
                    </div>
                  </div>
                ))}
                {pastHolds
                  .filter((h) => h.status !== 'CONFIRMED')
                  .map((h) => (
                    <div key={h.id} className="card item-row">
                      <div>
                        <strong>{h.eventName ?? h.eventId}</strong>{' '}
                        <span className="pill pill-expired">HOLD {h.status}</span>
                        <div className="muted" style={{ fontSize: '0.82rem', marginTop: 4 }}>
                          {h.seats} seat(s) released · {new Date(h.updatedAt).toLocaleString()}
                        </div>
                      </div>
                    </div>
                  ))}
              </div>
            </div>
          )}
        </section>
      )}

      {showCreateModal && (
        <div className="modal-backdrop" onClick={() => setShowCreateModal(false)}>
          <div className="card modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="section-header">
              <h2>Create Limited-Capacity Event</h2>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setShowCreateModal(false)}
              >
                <X size={15} />
              </button>
            </div>
            <form onSubmit={handleCreateEvent}>
              <div className="form-group">
                <label htmlFor="ev-name">Event Name</label>
                <input
                  id="ev-name"
                  className="input"
                  required
                  minLength={2}
                  placeholder="Midnight Synthwave Concert"
                  value={evName}
                  onChange={(e) => setEvName(e.target.value)}
                />
              </div>

              <div className="form-group">
                <label htmlFor="ev-capacity">Fixed Seat Capacity</label>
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

              <div className="form-group">
                <label htmlFor="ev-venue">Venue (optional)</label>
                <input
                  id="ev-venue"
                  className="input"
                  placeholder="Main Hall / Route 42 Express"
                  value={evVenue}
                  onChange={(e) => setEvVenue(e.target.value)}
                />
              </div>

              <div className="form-group">
                <label htmlFor="ev-starts">Start Date &amp; Time (optional)</label>
                <input
                  id="ev-starts"
                  type="datetime-local"
                  className="input"
                  value={evStartsAt}
                  onChange={(e) => setEvStartsAt(e.target.value)}
                />
              </div>

              <div className="form-group">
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

              <div className="row-actions" style={{ justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="btn btn-ghost"
                  onClick={() => setShowCreateModal(false)}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={busyKey === 'create-event'}
                >
                  {busyKey === 'create-event' ? 'Creating...' : 'Create Event'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
