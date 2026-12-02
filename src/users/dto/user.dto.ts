import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsEnum,
  IsInt,
  IsOptional,
  Max,
  Min,
  IsString,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';

export class UpdateUserDto {
  @ApiPropertyOptional({ example: 'Ada Obi', minLength: 2, maxLength: 100 })
  @IsOptional()
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name?: string;

  @ApiPropertyOptional({ example: '+2348012345678', description: '7-15 digits, optional leading +.' })
  @IsOptional()
  @IsString()
  @Matches(/^\+?[0-9]{7,15}$/, { message: 'phone must be a valid phone number' })
  phone?: string;
}

export class BlockUserDto {
  @ApiProperty({ example: true })
  @IsBoolean()
  isBlocked: boolean;

  @ApiPropertyOptional({
    example: 'Reported for harassment by three drivers',
    description: 'Shown to admins reviewing this account later. Not shown to the blocked user.',
  })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export const STAFF_ROLES = ['ADMIN', 'SUPPORT'] as const;

export class CreateStaffDto {
  @ApiProperty({ example: 'support@aiko.ng' })
  @IsEmail()
  email: string;

  @ApiProperty({ example: 'ChangeMe123!', minLength: 8 })
  @IsString()
  @MinLength(8)
  password: string;

  @ApiProperty({ example: 'Amina Yusuf', minLength: 2, maxLength: 100 })
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name: string;

  @ApiProperty({ enum: STAFF_ROLES, example: 'SUPPORT' })
  @IsEnum(STAFF_ROLES)
  role: (typeof STAFF_ROLES)[number];
}

export const DIRECTORY_TYPES = ['PASSENGER', 'DRIVER', 'STAFF'] as const;
export const DRIVER_APPROVAL_FILTERS = ['NOT_SUBMITTED', 'PENDING', 'APPROVED', 'REJECTED'] as const;
/** ONLINE, OFFLINE and DEBT_LOCKED only make sense on the DRIVER tab. */
export const DIRECTORY_STATUS_FILTERS = ['ACTIVE', 'BLOCKED', 'ONLINE', 'OFFLINE', 'DEBT_LOCKED'] as const;
export type DirectoryStatusFilter = (typeof DIRECTORY_STATUS_FILTERS)[number];

export class UserDirectoryQueryDto {
  @ApiPropertyOptional({
    enum: DIRECTORY_TYPES,
    example: 'DRIVER',
    description:
      'PASSENGER: app users who have not chosen to drive. DRIVER: anyone who chose to drive, whether or not they have submitted documents yet. STAFF: admin and support accounts.',
  })
  @IsOptional()
  @IsEnum(DIRECTORY_TYPES)
  type?: (typeof DIRECTORY_TYPES)[number];

  @ApiPropertyOptional({ example: 'ada', description: 'Name, email, phone or plate.' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  search?: string;

  @ApiPropertyOptional({
    enum: DRIVER_APPROVAL_FILTERS,
    description: 'DRIVER tab only. NOT_SUBMITTED means they chose to drive but never sent documents.',
  })
  @IsOptional()
  @IsEnum(DRIVER_APPROVAL_FILTERS)
  approval?: (typeof DRIVER_APPROVAL_FILTERS)[number];

  @ApiPropertyOptional({
    enum: DIRECTORY_STATUS_FILTERS,
    description:
      'ACTIVE: not blocked. BLOCKED: blocked accounts. DRIVER tab only: ONLINE (switched on for work), OFFLINE, DEBT_LOCKED (owed commission has reached their limit).',
  })
  @IsOptional()
  @IsEnum(DIRECTORY_STATUS_FILTERS)
  status?: DirectoryStatusFilter;

  @ApiPropertyOptional({ example: 1, minimum: 1, default: 1 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @ApiPropertyOptional({ example: 25, minimum: 1, maximum: 100, default: 25 })
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
