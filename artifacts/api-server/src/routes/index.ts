import { Router, type IRouter } from "express";
import healthRouter     from "./health";
import attestRouter     from "./attest";
import chainsRouter     from "./chains";
import networkRouter    from "./network";
import relayRouter      from "./relay";
import { mainnetSafetyGate } from "../lib/network";

const router: IRouter = Router();

// Keep the route tree fail-closed if it is ever mounted by another server.
// app.ts additionally mounts this before body parsing for the public service.
router.use(mainnetSafetyGate);
router.use(networkRouter);
router.use(healthRouter);
router.use(attestRouter);
router.use(chainsRouter);
router.use(relayRouter);

export default router;
