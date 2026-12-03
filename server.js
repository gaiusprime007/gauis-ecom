import app from "./src/app.js";
import { startEventListener } from "./src/modules/notifications/notifications.events.js";
import { startPayoutSweeper } from "./src/modules/payouts/payout.sweeper.js";
import { startCheckoutSweeper } from "./src/modules/checkout/complete.js";

import checkRouter from './src/routes/check.js';

const PORT = process.env.PORT || 5000;


app.use('/check', checkRouter);



app.listen(PORT, () => console.log(` API running on http://localhost:${PORT}`));

// Live notification fan-out (SSE). A failure here must not stop the API from
// serving — the feed still works by polling.
startEventListener().catch((err) =>
  console.error("[notifications] listener failed to start:", err.message)
);

// Clears earnings that couldn't be split at charge time — a farm with no
// payout account yet — so payouts never need a human to release them.
startPayoutSweeper();

// Safety net: completes any paid charge whose order wasn't created (a crash
// mid-flight, or a charge taken before this existed).
startCheckoutSweeper();




