import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';

export class AssignOrderDto {
  @ApiProperty({ format: 'uuid', description: 'The rider (driver profile id) to give the order to.' })
  @IsUUID()
  driverId: string;

  @ApiPropertyOptional({
    example: false,
    description:
      'Assign even though the rider has warnings (off shift, location out of date, over the debt limit, at capacity). Without it, such an assignment is refused with the warnings listed.',
  })
  @IsOptional()
  @IsBoolean()
  confirmWarnings?: boolean;
}

export class ReassignOrderDto extends AssignOrderDto {
  @ApiPropertyOptional({
    example: 'Rider not moving, phone off',
    description: 'Why the order is being moved. Kept in the audit log.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  reason?: string;
}
