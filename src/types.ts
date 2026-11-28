export interface UserDto {
  id: string;
  email: string;
  name: string;
  createdAt: string;
}

export interface EventDto {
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

export type HoldStatus = 'ACTIVE' | 'CONFIRMED' | 'CANCELLED' | 'EXPIRED';

export interface HoldDto {
  id: string;
  eventId: string;
  eventName?: string;
  userId: string;
  seats: number;
  status: HoldStatus;
  expiresAt: string;
  createdAt: string;
  updatedAt: string;
}

export type BookingStatus = 'CONFIRMED' | 'CANCELLED';

export interface BookingDto {
  id: string;
  eventId: string;
  eventName?: string;
  userId: string;
  holdId: string;
  seats: number;
  status: BookingStatus;
  idempotencyKey: string;
  createdAt: string;
  cancelledAt: string | null;
}

export interface ReconciliationDto {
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
