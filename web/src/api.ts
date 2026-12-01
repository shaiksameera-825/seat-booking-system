export interface User {
  id: string;
  email: string;
  name: string;
  createdAt: string;
}

export interface EventItem {
  id: string;
  organizerId: string;
  organizerName: string;
  name: string;
  description: string;
  venue: string;
  startsAt: string | null;
  capacity: number;
  heldSeats: number;
  bookedSeats: number;
  availableSeats: number;
  createdAt: string;
}

export interface HoldItem {
  id: string;
  eventId: string;
  eventName?: string;
  userId: string;
  seats: number;
  status: 'ACTIVE' | 'CONFIRMED' | 'CANCELLED' | 'EXPIRED';
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export interface BookingItem {
  id: string;
  eventId: string;
  eventName?: string;
  userId: string;
  holdId: string;
  seats: number;
  status: 'CONFIRMED' | 'CANCELLED';
  idempotencyKey: string;
  createdAt: string;
  cancelledAt: string | null;
}

export interface ReconciliationReport {
  eventId: string;
  eventName: string;
  capacity: number;
  heldSeats: number;
  bookedSeats: number;
  availableSeats: number;
  ledgerActiveHolds: number;
  ledgerConfirmedBookings: number;
  reconciled: boolean;
  checkedAt: string;
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function request<T>(url: string, options: RequestInit = {}): Promise<T> {
  const res = await fetch(url, {
    credentials: 'include',
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...(options.headers ?? {}),
    },
  });

  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    const code = payload?.error?.code ?? 'REQUEST_FAILED';
    const message =
      payload?.error?.message ??
      (res.status >= 500
        ? 'Backend server is not reachable on port 3000. Run "npm start" (http://localhost:3000) or "npm run dev" alongside "npm run dev:web".'
        : `Request failed (${res.status})`);
    throw new ApiError(res.status, code, message);
  }
  return (payload ?? {}) as T;
}

export const api = {
  me: () => request<{ user: User; holdTtlSeconds: number }>('/api/auth/me'),
  signup: (data: { name: string; email: string; password: string }) =>
    request<{ user: User }>('/api/auth/signup', { method: 'POST', body: JSON.stringify(data) }),
  login: (data: { email: string; password: string }) =>
    request<{ user: User }>('/api/auth/login', { method: 'POST', body: JSON.stringify(data) }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  listEvents: () => request<{ events: EventItem[]; holdTtlSeconds: number }>('/api/events'),
  createEvent: (data: {
    name: string;
    capacity: number;
    description?: string;
    venue?: string;
    startsAt?: string | null;
  }) => request<{ event: EventItem }>('/api/events', { method: 'POST', body: JSON.stringify(data) }),
  reconcileEvent: (eventId: string) =>
    request<{ reconciliation: ReconciliationReport }>(`/api/events/${eventId}/reconcile`),

  placeHold: (eventId: string, seats: number) =>
    request<{ hold: HoldItem; event: EventItem }>(`/api/events/${eventId}/holds`, {
      method: 'POST',
      body: JSON.stringify({ seats }),
    }),
  confirmHold: (holdId: string, idempotencyKey: string) =>
    request<{ booking: BookingItem; hold: HoldItem; event: EventItem; idempotentReplay: boolean }>(
      `/api/holds/${holdId}/confirm`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body: JSON.stringify({ idempotencyKey }),
      }
    ),
  cancelHold: (holdId: string) =>
    request<{ hold: HoldItem; event: EventItem }>(`/api/holds/${holdId}/cancel`, { method: 'POST' }),
  cancelBooking: (bookingId: string) =>
    request<{ booking: BookingItem; event: EventItem }>(`/api/bookings/${bookingId}/cancel`, {
      method: 'POST',
    }),
  myBookings: () => request<{ holds: HoldItem[]; bookings: BookingItem[] }>('/api/my/bookings'),
};
