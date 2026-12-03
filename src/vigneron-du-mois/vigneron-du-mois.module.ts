import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { JwtModule } from '@nestjs/jwt';
import { VigneronDuMoisService } from './vigneron-du-mois.service';
import { VigneronDuMoisController } from './vigneron-du-mois.controller';
import { VigneronDuMois, VigneronDuMoisSchema } from '../schemas/vigneron-du-mois.schema';
import { S3Service } from '../common/services/s3.service';

@Module({
  imports: [
    MongooseModule.forFeature([{ name: VigneronDuMois.name, schema: VigneronDuMoisSchema }]),
    JwtModule.register({}),
  ],
  controllers: [VigneronDuMoisController],
  providers: [VigneronDuMoisService, S3Service],
  exports: [VigneronDuMoisService],
})
export class VigneronDuMoisModule {}
