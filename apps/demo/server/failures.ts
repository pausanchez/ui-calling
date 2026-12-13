/**
 * Demo switches to simulate third-party outages, a chat whose last message is over 24 hours old, uploads whose
 * answer is lost after the server stored them (the e2e tests use it where the browser can't drop just the answer),
 * and a feature flag that switches the return screen off (`returnsOff`: the agent is refused show_order_return).
 */
export const failures = { ordersApi: false, carrierApi: false, schedulingApi: false, serviceWindowClosed: false, uploadAnswerLost: false, returnsOff: false };
