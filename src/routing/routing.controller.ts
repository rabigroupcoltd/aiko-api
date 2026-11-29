import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsLatitude, IsLongitude } from 'class-validator';
import { ResponsesService } from '../common/responses/responses.service';
import { ok } from '../common/responses/response.types';
import { ApiUnauthorized } from '../common/swagger/api-envelope.decorator';
import { RoutingService } from './routing.service';

export class RouteQueryDto {
  @ApiProperty({ example: 9.6139 })
  @Type(() => Number)
  @IsLatitude()
  fromLat: number;

  @ApiProperty({ example: 6.5569 })
  @Type(() => Number)
  @IsLongitude()
  fromLng: number;

  @ApiProperty({ example: 9.6421 })
  @Type(() => Number)
  @IsLatitude()
  toLat: number;

  @ApiProperty({ example: 6.5232 })
  @Type(() => Number)
  @IsLongitude()
  toLng: number;
}

@ApiTags('Routing')
@ApiBearerAuth('bearer')
@Controller('routes')
@UseGuards(AuthGuard('jwt'))
export class RoutingController {
  constructor(
    private routing: RoutingService,
    private response: ResponsesService,
  ) {}

  @Get()
  @ApiOperation({
    summary: 'Road route between two points',
    description:
      'For drawing the trip on the map. Returns `{ coordinates: [[lng, lat], …], distanceKm, durationMins, source }`. ' +
      '`source` is `osrm` when the line follows real roads (OpenStreetMap), or `estimate` for a straight line when routing is unavailable — draw that one differently. Cached for a day.',
  })
  @ApiUnauthorized()
  async route(@Query() q: RouteQueryDto) {
    try {
      const route = await this.routing.route({ lat: q.fromLat, lng: q.fromLng }, { lat: q.toLat, lng: q.toLng });
      return this.response.handle(ok(route));
    } catch (e) {
      return this.response.exception(e);
    }
  }
}
