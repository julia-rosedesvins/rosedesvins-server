import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';
import { UserRole } from './user.schema';

@Schema({
  timestamps: true,
  collection: 'login-otp-challenges',
})
export class LoginOtpChallenge extends Document {
  @Prop({
    type: Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  })
  userId: Types.ObjectId;

  @Prop({
    type: String,
    enum: Object.values(UserRole),
    required: true,
  })
  role: UserRole;

  @Prop({
    type: String,
    required: true,
  })
  codeHash: string;

  @Prop({
    type: Date,
    required: true,
    index: true,
  })
  expiresAt: Date;

  @Prop({
    type: Number,
    default: 0,
  })
  attempts: number;

  @Prop({
    type: Date,
    required: false,
    default: null,
  })
  consumedAt: Date | null;
}

export const LoginOtpChallengeSchema = SchemaFactory.createForClass(LoginOtpChallenge);
