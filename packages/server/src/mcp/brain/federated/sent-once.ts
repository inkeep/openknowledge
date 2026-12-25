// UPSTREAM(nodejs/undici#2898): closed, but fetch in Node 24.2.0 to 24.24.0 still repeats a request whose body it can replay when the answer is 421, and the repeat fails
// UPSTREAM(nodejs/undici#5006): merged, but fetch in Node 24.14.1 still fails a streamed body when the answer is 401, unless credentials are omitted
export function sentOnce(json: string) {
  return { body: new Blob([json]).stream(), duplex: 'half', credentials: 'omit' } as const;
}
