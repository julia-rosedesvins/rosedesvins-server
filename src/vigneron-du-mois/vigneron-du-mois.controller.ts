import {
  Controller,
  Get,
  Put,
  Post,
  Delete,
  Body,
  UseGuards,
  UseInterceptors,
  UploadedFile,
  ParseFilePipe,
  MaxFileSizeValidator,
  FileTypeValidator,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiTags, ApiOperation } from '@nestjs/swagger';
import { VigneronDuMoisService } from './vigneron-du-mois.service';
import {
  UpsertVigneronDuMoisDto,
  UpsertVigneronDuMoisSchema,
} from './dto/upsert-vigneron-du-mois.dto';
import { AdminGuard } from '../guards/admin.guard';
import { ZodValidationPipe } from '../pipes/zod-validation.pipe';

@ApiTags('Vigneron du mois')
@Controller('vigneron-du-mois')
export class VigneronDuMoisController {
  constructor(private readonly service: VigneronDuMoisService) {}

  @Get('active')
  @ApiOperation({ summary: 'Get active Vigneron du mois config (public)' })
  async getActive() {
    return this.service.getActive();
  }

  @Get('admin')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: 'Get Vigneron du mois config for admin' })
  async getAdmin() {
    return this.service.getOrCreate();
  }

  @Put('admin')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: 'Upsert Vigneron du mois fields' })
  async upsert(
    @Body(new ZodValidationPipe(UpsertVigneronDuMoisSchema)) dto: UpsertVigneronDuMoisDto,
  ) {
    return this.service.upsert(dto);
  }

  @Post('admin/image')
  @UseGuards(AdminGuard)
  @UseInterceptors(FileInterceptor('file'))
  @ApiOperation({ summary: 'Upload/replace Vigneron du mois image' })
  async uploadImage(
    @UploadedFile(
      new ParseFilePipe({
        validators: [
          new MaxFileSizeValidator({ maxSize: 5 * 1024 * 1024 }),
          new FileTypeValidator({ fileType: /(jpg|jpeg|png|webp)$/ }),
        ],
      }),
    )
    file: Express.Multer.File,
  ) {
    return this.service.uploadImage(file);
  }

  @Delete('admin/image')
  @UseGuards(AdminGuard)
  @ApiOperation({ summary: 'Remove Vigneron du mois image' })
  async deleteImage() {
    return this.service.deleteImage();
  }
}
