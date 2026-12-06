import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

@Schema({
  timestamps: true,
  collection: 'trusted-devices',
})
export class TrustedDevice extends Document {
  @Prop({
    type: Types.ObjectId,
    ref: 'User',
    required: true,
    index: true,
  })
  userId: Types.ObjectId;

  @Prop({
    type: String,
    required: true,
    index: true,
  })
  deviceTokenHash: string;

  @Prop({
    type: String,
    required: false,
    trim: true,
  })
  userAgent?: string;

  @Prop({
    type: Date,
    required: true,
  })
  lastUsedAt: Date;

  @Prop({
    type: Date,
    required: true,
    index: true,
  })
  expiresAt: Date;
}

export const TrustedDeviceSchema = SchemaFactory.createForClass(TrustedDevice);

TrustedDeviceSchema.index({ userId: 1, deviceTokenHash: 1 }, { unique: true });
