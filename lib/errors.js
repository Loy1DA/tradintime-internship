'use strict';
/** One error type for the whole app: every failure carries a stable code. */
class AppError extends Error {
  constructor(code, reason) {
    super(reason || code);
    this.code = code;
    this.reason = reason || code;
  }
  toJSON() { return { code: this.code, reason: this.reason }; }
}

const HTTP_STATUS = {
  BAD_REQUEST: 400, INVALID_ADDRESS: 400, SIGNATURE_LENGTH: 400,
  NOT_PROVEN: 401, PROOF_EXPIRED: 401, CHALLENGE_UNKNOWN: 401,
  CHALLENGE_EXPIRED: 401, NONCE_REPLAYED: 401, ADDRESS_MISMATCH: 401,
  MESSAGE_ALTERED: 401, SIGNATURE_INVALID: 401,
  TOKEN_INVALID: 401, TOKEN_EXPIRED: 401,
  NOT_FOUND: 404, PRESEASON: 403, NOT_INTERN: 409, ALREADY_GRADED: 409,
  ALREADY_CLOSED: 409, POSITION_CHANGED: 409, TA_LOCKED: 409,
  RATE_LIMITED: 429,
  INSUFFICIENT_CASH: 422, INVALID_TRADE: 422, NO_PRICE: 422, NO_WALLET: 422,
  PROVIDER_NOT_CONFIGURED: 501, UPSTREAM_ERROR: 502,
};

module.exports = { AppError, HTTP_STATUS };
