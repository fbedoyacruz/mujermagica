class LoyaltyError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.name = "LoyaltyError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

module.exports = { LoyaltyError };
