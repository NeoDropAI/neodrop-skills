// Usage / argument errors exit with code 2 (distinct from runtime/API errors with code 1).
export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UsageError';
  }
}
