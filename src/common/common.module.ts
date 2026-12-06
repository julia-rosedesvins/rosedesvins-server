import { Global, Module } from '@nestjs/common';
import { S3Service } from './services/s3.service';
import { ImageTransformService } from './services/image-transform.service';

@Global()
@Module({
  providers: [S3Service, ImageTransformService],
  exports: [S3Service, ImageTransformService],
})
export class CommonModule {}
