import { randomBytes, timingSafeEqual } from "node:crypto";

interface Ticket {
  cameraId: number;
  expiresAt: number;
}

/**
 * Short-lived, camera-scoped access tickets. Browsers cannot attach an Authorization header to an
 * <img src> MJPEG stream, so an authenticated client first asks for a ticket and puts it in the URL.
 * Tickets live in memory only and are checked once, when a stream or snapshot request starts.
 */
export class CameraTicketService {
  ttlMs = 10 * 60 * 1000;
  private readonly tickets = new Map<string, Ticket>();

  issue(cameraId: number): { ticket: string; expiresAt: number } {
    this.sweep();
    const ticket = randomBytes(24).toString("base64url");
    const expiresAt = Date.now() + this.ttlMs;
    this.tickets.set(ticket, { cameraId, expiresAt });
    return { ticket, expiresAt };
  }

  isValid(ticket: unknown, cameraId: number): boolean {
    if (typeof ticket !== "string" || ticket.length < 16 || ticket.length > 128) return false;
    const entry = this.tickets.get(ticket);
    if (!entry) return false;
    if (entry.expiresAt < Date.now()) {
      this.tickets.delete(ticket);
      return false;
    }
    const a = Buffer.from(String(entry.cameraId));
    const b = Buffer.from(String(cameraId));
    return a.length === b.length && timingSafeEqual(a, b);
  }

  revokeAll() {
    this.tickets.clear();
  }

  private sweep() {
    const now = Date.now();
    for (const [key, t] of this.tickets) if (t.expiresAt < now) this.tickets.delete(key);
  }
}
