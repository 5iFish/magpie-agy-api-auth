const rejectedFetch: typeof fetch = Object.assign(async () => {
  process.stderr.write("UNEXPECTED_NETWORK_CALL\n")
  throw new Error("Offline host fixture refuses network access.")
}, globalThis.fetch)
globalThis.fetch = rejectedFetch
await import(process.argv[2])
