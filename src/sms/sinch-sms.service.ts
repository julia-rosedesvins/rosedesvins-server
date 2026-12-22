import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios from 'axios';

export interface SendSmsParams {
  to: string;
  body: string;
}

@Injectable()
export class SinchSmsService {
  private readonly logger = new Logger(SinchSmsService.name);
  private cachedToken: { accessToken: string; expiresAt: number } | null = null;

  constructor(private readonly configService: ConfigService) {}

  /**
   * Normalize FR-friendly or E.164 numbers to E.164 (+...).
   * Returns null if the number cannot be normalized.
   */
  normalizeToE164(phone: string | null | undefined): string | null {
    if (!phone || typeof phone !== 'string') return null;
    let digits = phone.trim().replace(/[\s.\-()]/g, '');
    if (!digits) return null;

    if (digits.startsWith('00')) {
      digits = `+${digits.slice(2)}`;
    }

    // French national format 0XXXXXXXXX → +33XXXXXXXXX
    if (/^0[1-9]\d{8}$/.test(digits)) {
      digits = `+33${digits.slice(1)}`;
    }

    if (!digits.startsWith('+')) {
      if (/^[1-9]\d{7,14}$/.test(digits)) {
        digits = `+${digits}`;
      } else {
        return null;
      }
    }

    if (!/^\+[1-9]\d{7,14}$/.test(digits)) {
      return null;
    }

    return digits;
  }

  isConfigured(): boolean {
    const projectId = this.configService.get<string>('SINCH_PROJECT_ID');
    const appId = this.configService.get<string>('SINCH_APP_ID');
    const keyId = this.configService.get<string>('SINCH_KEY_ID');
    const keySecret = this.configService.get<string>('SINCH_KEY_SECRET');
    const from = this.configService.get<string>('SINCH_FROM_NUMBER');
    return Boolean(projectId && appId && keyId && keySecret && from);
  }

  private getConversationBaseUrl(): string {
    const region = (this.configService.get<string>('SINCH_REGION') || 'eu').toLowerCase();
    // Conversation API hosts: eu / us
    return `https://${region}.conversation.api.sinch.com`;
  }

  /**
   * OAuth2 client_credentials with Access Key ID + Secret.
   */
  private async getAccessToken(): Promise<string> {
    const now = Date.now();
    if (this.cachedToken && this.cachedToken.expiresAt > now + 30_000) {
      return this.cachedToken.accessToken;
    }

    const keyId = this.configService.get<string>('SINCH_KEY_ID');
    const keySecret = this.configService.get<string>('SINCH_KEY_SECRET');
    if (!keyId || !keySecret) {
      throw new Error('Sinch Access Key is not configured (SINCH_KEY_ID, SINCH_KEY_SECRET)');
    }

    const basic = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
    const response = await axios.post(
      'https://auth.sinch.com/oauth2/token',
      new URLSearchParams({ grant_type: 'client_credentials' }).toString(),
      {
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        timeout: 15000,
      },
    );

    const accessToken = response.data?.access_token;
    const expiresIn = Number(response.data?.expires_in) || 3600;
    if (!accessToken) {
      throw new Error('Sinch OAuth did not return an access_token');
    }

    this.cachedToken = {
      accessToken,
      expiresAt: now + expiresIn * 1000,
    };
    return accessToken;
  }

  /**
   * Send an SMS via Sinch Conversation API.
   * Throws if config is missing or the API call fails.
   */
  async sendSms({ to, body }: SendSmsParams): Promise<{ messageId?: string }> {
    const projectId = this.configService.get<string>('SINCH_PROJECT_ID');
    const appId = this.configService.get<string>('SINCH_APP_ID');
    const from = this.configService.get<string>('SINCH_FROM_NUMBER');

    if (!projectId || !appId || !from) {
      throw new Error(
        'Sinch SMS is not configured (SINCH_PROJECT_ID, SINCH_APP_ID, SINCH_FROM_NUMBER, plus SINCH_KEY_ID / SINCH_KEY_SECRET)',
      );
    }

    const e164 = this.normalizeToE164(to);
    if (!e164) {
      throw new Error(`Invalid phone number for SMS: ${to}`);
    }

    const accessToken = await this.getAccessToken();
    const url = `${this.getConversationBaseUrl()}/v1/projects/${projectId}/messages:send`;

    const payload = {
      app_id: appId,
      recipient: {
        identified_by: {
          channel_identities: [
            {
              channel: 'SMS',
              identity: e164,
            },
          ],
        },
      },
      message: {
        text_message: {
          text: body,
        },
      },
      channel_properties: {
        SMS_SENDER: from,
      },
    };

    try {
      const response = await axios.post(url, payload, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        timeout: 15000,
      });

      const messageId =
        response.data?.message_id ||
        response.data?.accepted_time ||
        response.data?.id;
      this.logger.log(`📱 SMS sent to ${e164} via Conversation API (${messageId || 'ok'})`);
      return { messageId: messageId ? String(messageId) : undefined };
    } catch (error: any) {
      const detail =
        error?.response?.data?.error?.message ||
        error?.response?.data?.message ||
        error?.response?.data?.text ||
        JSON.stringify(error?.response?.data) ||
        error?.message ||
        'Unknown Sinch error';
      this.logger.error(`❌ Sinch Conversation SMS failed to ${e164}: ${detail}`);
      throw new Error(`Sinch SMS send failed: ${detail}`);
    }
  }
}
