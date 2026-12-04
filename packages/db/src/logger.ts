type LogPayload = Record<string, unknown>

export const logger = {
  info(message: string, payload?: LogPayload): void {
    if (payload) {
      console.log(`[testlane] ${message}`, payload)
    } else {
      console.log(`[testlane] ${message}`)
    }
  },
  warn(message: string, payload?: LogPayload): void {
    if (payload) {
      console.warn(`[testlane] ${message}`, payload)
    } else {
      console.warn(`[testlane] ${message}`)
    }
  },
  error(message: string, payload?: LogPayload): void {
    if (payload) {
      console.error(`[testlane] ${message}`, payload)
    } else {
      console.error(`[testlane] ${message}`)
    }
  },
}
