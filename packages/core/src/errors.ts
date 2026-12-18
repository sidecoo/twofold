export class TwofoldCoreError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

export class ReadOnlyWalletError extends TwofoldCoreError {
  constructor(action: string) {
    super(`cannot perform "${action}" on a read-only wallet profile`);
  }
}

export class ContextRoleError extends TwofoldCoreError {
  constructor(action: string, role: string, expected: string) {
    super(`cannot perform "${action}" in context role "${role}" (requires ${expected})`);
  }
}

export class InvalidPaymentRequestError extends TwofoldCoreError {
  constructor(message: string) {
    super(message);
  }
}

export class InsufficientBalanceError extends TwofoldCoreError {
  constructor(message: string) {
    super(message);
  }
}

export class ExitIpCollisionError extends TwofoldCoreError {
  constructor(readonly exitIp: string, readonly otherRole: string) {
    super(`context exit IP ${exitIp} matches the last ${otherRole} context exit IP; refusing to proceed`);
  }
}

export class YieldMathError extends TwofoldCoreError {
  constructor(message: string) {
    super(message);
  }
}

export class ApprovalVerificationError extends TwofoldCoreError {
  constructor(message: string) {
    super(message);
  }
}

export class RelayQuoteError extends TwofoldCoreError {
  constructor(message: string) {
    super(message);
  }
}
