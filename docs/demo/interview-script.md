# Interview Demo Script (4 Minutes)

The demo uses a defective release, because it shows the most common mistake: blaming a deployment only for being recent. Prepare it ten minutes ahead, since detection needs two 30-second windows.

## Before You Start

```bash
docker compose -p incidentiq -f compose.yaml --profile telemetry up -d --wait
make seed
make demo-release
```

`make demo-release` sends its own traffic, records the deployment, introduces the fault, waits for the incident, runs the investigation, rolls the simulation back and checks recovery. It prints one line per step and fails if the diagnosis is wrong. Open the resulting incident at `http://127.0.0.1:3000`.

To avoid any risk on the day, run `make demo-recorded` instead and open "High 5xx error rate on sim-order" in the recorded project. The figures below come from that run.

With `AI_PROVIDER=openai`, the investigation is paid and takes about half a minute. In `fixture` mode it is free and the causal analysis alone names the cause.

## 0:00 What Failed

Open the incident. "Checkout requests return errors. The gateway and the order service both alert, and payment is healthy. Two services complain, so which one is the origin?"

## 0:30 How It Was Detected

Open the chronology. "This is a rule, not a model: at least 10% of requests failed in two windows in a row. Here it was 42%. Both alerts joined one incident, because the two services call each other."

## 1:00 Which Evidence Was Collected

Open the evidence list and follow one citation. "Every item points to a log line, trace, measurement or deployment. The model can cite only what is in this list. An invented reference is removed."

## 1:40 Which Tools Were Used

Open the investigation steps. "The agent has 31 read-only tools and used 17 calls here, for 34 seconds and about one and a half cents. It got the basics first, then chose these extra calls and gave a purpose for each. It cannot run a shell command or its own SQL, and it has no database password. A call to an unknown tool is refused and recorded."

## 2:20 Why the Cause Was Accepted

Open the hypotheses. "The order service failed, and nothing it calls failed. The deployment came just before the first error. Timing alone keeps this at low confidence. It leads because the errors started with that release and come from the changed service itself."

Show the alternative. "The second hypothesis says the order service gave up early on payment calls. That is a true symptom, but it does not say what changed."

## 3:00 How It Was Resolved

Show the review and the recovery. "A person accepted the finding. The platform proposes a rollback but never runs one. In the simulation an operator rolled it back, and the platform saw three healthy windows."

## 3:30 What the Evaluation Measured

Open [Evaluation Results](../evaluation-results.md). "I compared seven strategies on the same incidents, from fixed rules to the full agent, on 84 cases that were frozen before the run. That shows what the model adds over plain causal analysis, and also where it does not help."

## Likely Questions

**Why not give the model all the logs?** That is one of the seven strategies, so the results page answers it with numbers.

**What if the model is wrong?** Code checks each hypothesis against the measurements, rejects contradicted ones and keeps the reason. A person decides. The original output stays next to the human correction.

**What if there is no evidence?** The investigation ends as `insufficient_evidence` without a cause. Healthy cases in the evaluation measure this.

**How is cost limited?** Each run reserves its maximum before the first call. A call with an unknown outcome is charged in full and never repeated.

**What would production need?** TLS, a secret store, single sign-on, retention rules, and an evaluation on real incidents. The accuracy here comes from a simulator.
