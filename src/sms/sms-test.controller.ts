import { Body, Controller, Get, Post } from '@nestjs/common';
import { ApiBody, ApiOperation, ApiTags } from '@nestjs/swagger';
import { SinchSmsService } from './sinch-sms.service';

@ApiTags('SMS Testing')
@Controller('v1/sms-test')
export class SmsTestController {
  constructor(private readonly sinchSmsService: SinchSmsService) {}

  @Get('status')
  @ApiOperation({
    summary: 'Check Sinch SMS configuration',
    description:
      'Returns whether required Sinch Conversation API env vars are set (does not reveal secrets).',
  })
  getStatus() {
    return {
      success: true,
      configured: this.sinchSmsService.isConfigured(),
      message: this.sinchSmsService.isConfigured()
        ? 'Sinch SMS env vars look present'
        : 'Missing one or more of SINCH_PROJECT_ID, SINCH_APP_ID, SINCH_KEY_ID, SINCH_KEY_SECRET, SINCH_FROM_NUMBER',
    };
  }

  @Post('send')
  @ApiOperation({
    summary: 'Send a test SMS',
    description:
      'Sends a one-off SMS via Sinch Conversation API. Use your own phone in E.164 (e.g. +336...).',
  })
  @ApiBody({
    schema: {
      type: 'object',
      required: ['to'],
      properties: {
        to: {
          type: 'string',
          example: '+33612345678',
          description: 'Recipient phone (E.164 or French 06…)',
        },
        body: {
          type: 'string',
          example: 'Test Rose des Vins — SMS Sinch OK',
          description: 'Optional message body',
        },
      },
    },
  })
  async sendTest(
    @Body() body: { to?: string; body?: string },
  ): Promise<{ success: boolean; message: string; messageId?: string }> {
    const to = body?.to?.trim();
    if (!to) {
      return { success: false, message: 'Missing "to" phone number' };
    }

    const normalized = this.sinchSmsService.normalizeToE164(to);
    if (!normalized) {
      return {
        success: false,
        message: `Invalid phone number: ${to}. Use E.164 like +33612345678`,
      };
    }

    if (!this.sinchSmsService.isConfigured()) {
      return {
        success: false,
        message:
          'Sinch not configured. Set SINCH_PROJECT_ID, SINCH_APP_ID, SINCH_KEY_ID, SINCH_KEY_SECRET, SINCH_FROM_NUMBER',
      };
    }

    try {
      const text =
        body?.body?.trim() ||
        'Test Rose des Vins — SMS Sinch OK';
      const result = await this.sinchSmsService.sendSms({
        to: normalized,
        body: text,
      });
      return {
        success: true,
        message: `SMS sent to ${normalized}`,
        messageId: result.messageId,
      };
    } catch (error: any) {
      return {
        success: false,
        message: error?.message || 'SMS send failed',
      };
    }
  }
}
