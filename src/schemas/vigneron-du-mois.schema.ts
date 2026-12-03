import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document } from 'mongoose';

@Schema({ timestamps: true, collection: 'vigneron_du_mois' })
export class VigneronDuMois extends Document {
  @Prop({ default: 'Notre Vigneron du mois' })
  heading: string;

  @Prop({ default: '' })
  paragraph: string;

  @Prop({ default: '' })
  imageUrl: string;

  @Prop({ default: 'Découvrir' })
  buttonLabel: string;

  @Prop({ default: '' })
  buttonUrl: string;

  @Prop({ default: false })
  isActive: boolean;
}

export const VigneronDuMoisSchema = SchemaFactory.createForClass(VigneronDuMois);
