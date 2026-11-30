export class Subrequests {
  #remaining: number;

  constructor(limit: number) {
    this.#remaining = limit;
  }

  get remaining() {
    return this.#remaining;
  }

  fetch: typeof fetch = async (input, init) => {
    init?.signal?.throwIfAborted();
    this.charge();
    return fetch(input, init);
  };

  charge() {
    if (this.#remaining <= 0)
      throw new Error("External request budget exhausted");
    this.#remaining--;
  }
}
