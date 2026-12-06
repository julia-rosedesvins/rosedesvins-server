import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ConfigModule } from '@nestjs/config';
import { OutilService } from './outil.service';
import { OutilController } from './outil.controller';
import { Outil, OutilSchema } from '../schemas/outil.schema';
@Module({
  imports: [
    MongooseModule.forFeature([{ name: Outil.name, schema: OutilSchema }]),
    ConfigModule,
  ],
  controllers: [OutilController],
  providers: [OutilService],
  exports: [OutilService],
})
export class OutilModule {}
