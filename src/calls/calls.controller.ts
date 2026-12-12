import { Controller, Get, Param, Post, UseGuards } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiTags } from '@nestjs/swagger';
import { CurrentUser, JwtUser } from '../common/current-user.decorator';
import { ResponsesService } from '../common/responses/responses.service';
import {
  ApiConflict,
  ApiCreatedEnvelope,
  ApiForbidden,
  ApiNotFound,
  ApiOkEnvelope,
  ApiUnauthorized,
  ApiValidationError,
} from '../common/swagger/api-envelope.decorator';
import { CallsService, RING_TIMEOUT_SECONDS } from './calls.service';

const CALL_EXAMPLE = {
  id: '3f2b8c1e-7d4a-4e1b-9c6f-0a5d2e8b7c41',
  orderId: '9c7e2a41-3b08-4f6d-95a2-7e1c4d8b0f33',
  orderCode: 'KMX-472',
  roomName: 'aiko-call-3f2b8c1e-7d4a-4e1b-9c6f-0a5d2e8b7c41',
  status: 'RINGING',
  caller: { id: 'u-customer', name: 'Musa Ibrahim', photoUrl: null, role: 'CUSTOMER' },
  callee: { id: 'u-rider', name: 'Sani Bello', photoUrl: null, role: 'RIDER' },
  createdAt: '2026-12-12T10:00:00.000Z',
  answeredAt: null,
  endedAt: null,
  endReason: null,
  endedBy: null,
};

const CONNECTION_EXAMPLE = { url: 'wss://aiko.livekit.cloud', token: 'eyJhbGciOi…' };

const ORDER_ID_PARAM = { name: 'id', format: 'uuid', example: CALL_EXAMPLE.orderId } as const;
const CALL_ID_PARAM = { name: 'callId', format: 'uuid', example: CALL_EXAMPLE.id } as const;

@ApiTags('Calls')
@ApiBearerAuth('bearer')
@Controller()
@UseGuards(AuthGuard('jwt'))
export class CallsController {
  constructor(
    private calls: CallsService,
    private response: ResponsesService,
  ) {}

  @Post('orders/:id/calls')
  @ApiOperation({
    summary: 'Call the other person on an order',
    description:
      `In-app voice call between the customer and the assigned rider, over LiveKit. Returns the caller's room token straight away; the callee is rung over the \`/ride\` socket (\`CALL_INCOMING\`) and a high-priority push, and has ${RING_TIMEOUT_SECONDS}s to answer before the call ends as MISSED. One call per order: a new call replaces the caller's own earlier one, but not one the other person is ringing them with (409).`,
  })
  @ApiParam(ORDER_ID_PARAM)
  @ApiCreatedEnvelope({ call: CALL_EXAMPLE, connection: CONNECTION_EXAMPLE }, { message: 'Calling' })
  @ApiValidationError('You can call once a rider takes the order')
  @ApiConflict('Sani Bello is calling you right now')
  @ApiUnauthorized()
  @ApiForbidden('You are not a participant in this trip')
  @ApiNotFound('Order not found')
  async start(@Param('id') orderId: string, @CurrentUser() user: JwtUser) {
    try {
      return this.response.handleCreated(await this.calls.startCall(orderId, user), 'Calling');
    } catch (e) {
      return this.response.exception(e);
    }
  }

  @Get('calls/:callId')
  @ApiOperation({
    summary: 'Read a call',
    description: 'For a phone opened from a ringing notification: is this call still ringing?',
  })
  @ApiParam(CALL_ID_PARAM)
  @ApiOkEnvelope(CALL_EXAMPLE)
  @ApiUnauthorized()
  @ApiForbidden('This is not your call')
  @ApiNotFound('This call has ended')
  async get(@Param('callId') callId: string, @CurrentUser() user: JwtUser) {
    try {
      return this.response.handle(await this.calls.getCall(callId, user));
    } catch (e) {
      return this.response.exception(e);
    }
  }

  @Post('calls/:callId/accept')
  @ApiOperation({
    summary: 'Answer a call',
    description: 'Callee only. Returns the room token. The caller hears `CALL_ACCEPTED` over the socket.',
  })
  @ApiParam(CALL_ID_PARAM)
  @ApiOkEnvelope({ call: { ...CALL_EXAMPLE, status: 'ACTIVE' }, connection: CONNECTION_EXAMPLE })
  @ApiValidationError('The caller hung up')
  @ApiUnauthorized()
  @ApiForbidden('Only the person being called can answer')
  @ApiNotFound('This call has ended')
  async accept(@Param('callId') callId: string, @CurrentUser() user: JwtUser) {
    try {
      return this.response.handle(await this.calls.acceptCall(callId, user), { message: 'Connected' });
    } catch (e) {
      return this.response.exception(e);
    }
  }

  @Post('calls/:callId/decline')
  @ApiOperation({ summary: 'Decline a ringing call', description: 'Callee only. Idempotent.' })
  @ApiParam(CALL_ID_PARAM)
  @ApiOkEnvelope({ ...CALL_EXAMPLE, status: 'ENDED', endReason: 'DECLINED' })
  @ApiUnauthorized()
  @ApiForbidden('Only the person being called can decline')
  @ApiNotFound('This call has ended')
  async decline(@Param('callId') callId: string, @CurrentUser() user: JwtUser) {
    try {
      return this.response.handle(await this.calls.declineCall(callId, user), { message: 'Declined' });
    } catch (e) {
      return this.response.exception(e);
    }
  }

  @Post('calls/:callId/end')
  @ApiOperation({
    summary: 'Hang up',
    description:
      'Either participant. Before an answer this cancels the call (or declines it, for the callee). Both sides hear `CALL_ENDED`. Idempotent.',
  })
  @ApiParam(CALL_ID_PARAM)
  @ApiOkEnvelope({ ...CALL_EXAMPLE, status: 'ENDED', endReason: 'COMPLETED' })
  @ApiUnauthorized()
  @ApiForbidden('This is not your call')
  @ApiNotFound('This call has ended')
  async end(@Param('callId') callId: string, @CurrentUser() user: JwtUser) {
    try {
      return this.response.handle(await this.calls.endCall(callId, user), { message: 'Call ended' });
    } catch (e) {
      return this.response.exception(e);
    }
  }
}
