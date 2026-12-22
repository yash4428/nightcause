# Pull-the-plug test, 2026-12-22 (notes written by the team, not by the agents)

The log files in this folder are exactly what the agents wrote. Nothing in them was edited.

1. **12:12:20** Started a 1-hour shift: `npx tsx src/workflow/night-shift.ts --hours 1`.
2. **12:12:33** Injected `paymentFailure=100%` by hand with `npx tsx chaos/flip.ts paymentFailure 100%`. The command logs to `chaos.log`, which the agents never read.
3. **12:16:26** The Watcher opened `inc-007` and the Investigator named `payment`. Then `draft_fix#0` started and Tirion began writing the fix.
4. **12:16:33** We killed the shift and its Tirion child with `kill -9`. No shutdown handler ran.
5. **12:16:47** We restarted it with the same command. The log shows:
   - "the previous process stopped without a goodbye";
   - `RESUME inc-007 at step 3 of 12 (draft_fix#0); already done: detect, investigate`;
   - those two steps replayed from the Omega journal, not run again.
6. **12:17:43** Tirion finished and the shift opened **one** PR, [#12](https://github.com/yash4428/nightcause/pull/12). There was no duplicate PR or branch.
7. **12:38** SonarQube Cloud never analysed PR #12, although it analysed `main` at the same time. After its 20-minute wait the Gatekeeper marked the PR `rootcause:needs-human` and left it as a draft instead of guessing.
8. **About 12:31** We reverted the fault (`chaos/flip.ts paymentFailure off`). The shift ended at 13:12 and wrote `reports/2026-12-22.md`.
