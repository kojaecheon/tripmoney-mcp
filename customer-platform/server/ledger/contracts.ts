import { IdentityError, type Actor } from '../../core/contracts.js';
import type { LedgerChange, LedgerCommand, LedgerDTO } from '../../core/ledger/contracts.js';
import type { Awaitable, Operation } from '../identity/contracts.js';

/** Validation fields whose fixed sentence travels with the public error. */
export const ledgerReasonMessages = Object.freeze({
  inactiveBalance: '참여 해제된 동행자의 정산 금액이 달라지는 변경입니다. 그 동행자가 초대를 다시 수락해 참여한 뒤 변경해 주세요.',
  inactiveParty: '상대 동행자가 참여 해제되어 취소 요청을 확인할 수 없습니다. 그 동행자가 초대를 다시 수락해 참여한 뒤 요청해 주세요.',
});
export function ledgerReason(field: keyof typeof ledgerReasonMessages): never {
  throw new IdentityError('validation',ledgerReasonMessages[field],field);
}

export interface LedgerService {
  get(actor: Actor, tripId: string): Promise<LedgerDTO>;
  execute(actor: Actor, tripId: string, command: LedgerCommand, expectedRevision: number, operationId: string): Promise<LedgerChange>;
}
export interface PreparedCommand {
  command: LedgerCommand; expectedRevision: number; operation: Operation;
}
export interface LedgerRepository {
  get(actor: Actor, tripId: string): Awaitable<LedgerDTO>;
  execute(actor: Actor, tripId: string, prepare: () => PreparedCommand): Awaitable<LedgerChange>;
}
