import { Module } from '@nestjs/common';
import { SinchSmsService } from './sinch-sms.service';
import { SmsTestController } from './sms-test.controller';

@Module({
  controllers: [SmsTestController],
  providers: [SinchSmsService],
  exports: [SinchSmsService],
})
export class SmsModule {}
