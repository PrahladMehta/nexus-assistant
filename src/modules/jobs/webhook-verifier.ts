import { Receiver } from '@upstash/qstash';
import { AppError, UnauthenticatedError } from '../../core/errors/app-error.js';

export interface WebhookVerifier {
  /** Throws UnauthenticatedError on a bad signature. */
  verify(input: { signature: string; body: string }): Promise<void>;
}

/**
 * Verifies the `Upstash-Signature` JWT against the raw body and the exact published URL
 * (built from PUBLIC_BASE_URL, never from the incoming request). Tries the current then
 * the next signing key, so key rotation has no downtime.
 */
export class QStashWebhookVerifier implements WebhookVerifier {
  private readonly receiver: Receiver;

  constructor(
    keys: { current: string; next: string },
    private readonly webhookUrl: string,
  ) {
    this.receiver = new Receiver({
      currentSigningKey: keys.current,
      nextSigningKey: keys.next,
      // Never accept the local dev server's keys implicitly (QSTASH_DEV).
      devMode: false,
    });
  }

  async verify({ signature, body }: { signature: string; body: string }): Promise<void> {
    try {
      await this.receiver.verify({ signature, body, url: this.webhookUrl, clockTolerance: 5 });
    } catch {
      throw new UnauthenticatedError('Invalid webhook signature');
    }
  }
}

/** Used when signing keys are not configured (local inline mode): the webhook is closed. */
export class DisabledWebhookVerifier implements WebhookVerifier {
  async verify(): Promise<void> {
    throw new AppError('SERVICE_UNAVAILABLE', 'Webhooks are not configured in this environment');
  }
}
