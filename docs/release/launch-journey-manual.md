# Launch journey — manual checklist

Part 2 of the launch gate. Daniel runs these by hand. **Leave every Result blank until that step has actually been run.** Do not copy a result from another step.

Automated Part 1 lives in `apps/dashboard/e2e-cloud/journey/` and is not a substitute for this list.

Use a clean machine unless a step says otherwise. Record the date, the image digest or published page URL, and what you saw.

## Stage 1

### 1. Install and pair the runner on a clean Mac

**Steps**

1. Open the published runner install page. Do not use a local README or a checkout.
2. Follow only the commands on that page to install the runner.
3. In the console, choose Connect a computer and copy the pairing command.
4. Run that command on the Mac.
5. Confirm the computer appears in the console with its label.

**Expected**

The Mac pairs using only the published page. The console shows the computer as connected. The pairing code is not shown again after it is used.

| Result | |
| Evidence | |
| Date | |

### 2. Phone install, coding agent, passkey approval

**Steps**

1. Install the web app on an iPhone.
2. Install the web app on an Android phone.
3. On each phone, over mobile data (Wi-Fi off), start a coding agent on the paired Mac.
4. When an action asks for approval, approve it with a passkey.

**Expected**

Both phones install the web app. Each phone can start the coding agent on the Mac over mobile data. Passkey approval succeeds. The action runs only after approval.

| Result | |
| Evidence | |
| Date | |

### 3. Rewind, then a real pull request

**Steps**

1. On a coding-agent thread that has finished a turn, choose Rewind and confirm.
2. Check the worktree files match the checkpoint.
3. Ask for a pull request, review the approval contents, and approve.
4. Open the pull request on GitHub.

**Expected**

Rewind restores the thread worktree and does not change the original checkout. The pull request exists on GitHub for the thread branch.

| Result | |
| Evidence | |
| Date | |

### 4. Real scan and spreadsheet sources

**Steps**

1. Upload a real scan (photo or scanned PDF).
2. Upload a real spreadsheet.
3. Ask a question whose answer is in each file.
4. Open each source and compare it with the original file.

**Expected**

Each answer cites a source. The scan source opens the right page picture. The spreadsheet source opens the right sheet and row. The cited passage matches the original.

| Result | |
| Evidence | |
| Date | |

### 5. Close the Mac lid, send a message, open the lid

**Steps**

1. Close the paired Mac lid.
2. From the console, send a message on a coding-agent thread for that computer.
3. Open the lid.
4. Wait for the computer to reconnect.

**Expected**

While the lid is closed the thread says the computer is offline and the message is not lost. After the lid opens, the computer reconnects and the waiting work continues or reports a clear failure. Nothing is applied twice.

| Result | |
| Evidence | |
| Date | |

### 6. T11 sandbox script

**Steps**

1. Run the Mac sandbox script from the T11 pull request.
2. Keep the full terminal output.

**Expected**

Reads of `~/.ssh`, writes to `~/Desktop`, hook edits, worktree `.git` replacement, `commondir` edits, moving `main`, creating `.git/rebase-merge`, and reading runner credentials fail. A normal edit and commit in the worktree succeed.

| Result | |
| Evidence | |
| Date | |

### 7. Remove the runner

**Steps**

1. Run the published remove / unpair commands.
2. Check LaunchAgents, `~/.ClawQL/runner`, and the console computer list.

**Expected**

The LaunchAgent is gone. Runner credentials are gone. The console shows the computer disconnected. No leftover runner process is running.

| Result | |
| Evidence | |
| Date | |

## Stage 2

### 8. One setup command, phone scan, local model over mobile data

**Steps**

1. On a clean Mac, run the published one setup command.
2. Scan the code with the phone.
3. Turn Wi-Fi off. Chat with the local model over mobile data.

**Expected**

Setup finishes from that one command. The phone pairs from the code. Local-model chat works on mobile data.

| Result | |
| Evidence | |
| Date | |

### 9. Same PDF on the local model and the cloud model

**Steps**

1. Upload one PDF.
2. Ask the same question on the local model and on the cloud model.
3. Compare the sources.

**Expected**

When the org allows cloud use of documents, both answers cite the same sources.

| Result | |
| Evidence | |
| Date | |

### 10. Lock the phone mid-answer, unlock, Continue

**Steps**

1. Start a local-model answer on the phone.
2. Lock the phone before the answer finishes.
3. Unlock and press Continue.

**Expected**

The answer continues or resumes from the saved partial text. The thread does not invent a finished answer.

| Result | |
| Evidence | |
| Date | |

### 11. Alert, open, approve

**Steps**

1. Start an action that needs approval.
2. Wait for the phone alert.
3. Open the alert and approve.

**Expected**

The alert arrives. Opening it shows the waiting action. Approval applies once.

| Result | |
| Evidence | |
| Date | |

### 12. Tailscale off, then Headscale

**Steps**

1. Turn Tailscale off on the phone.
2. Read the message shown.
3. Repeat Stage 2 step 8 and this step with Headscale.

**Expected**

With Tailscale off, the phone shows a clear message and does not pretend the local model is reachable. Headscale setup and chat work without a Tailscale account.

| Result | |
| Evidence | |
| Date | |

### 13. Remove the phone

**Steps**

1. Remove the phone from the account.
2. Try to open the console and approve from that phone.

**Expected**

The phone is locked out. Its key and alerts stop working.

| Result | |
| Evidence | |
| Date | |

## Stage 3

### 14. Ontologiql Local with the internet off

**Steps**

1. Install Ontologiql Local on a Mac.
2. Turn off that Mac's internet connection.
3. From another device on the same network, sign in, upload a PDF, ask a question, and open the source page.

**Expected**

Sign-in, upload, ask, and source open all work. A network recording shows no outside connection.

| Result | |
| Evidence | |
| Date | |

### 15. Shared Mac Studio, MacBook Air with no model

**Steps**

1. Share the Mac Studio.
2. On a MacBook Air with no model installed, ask a question that needs the shared computer.
3. Keep using the Mac Studio for something heavy and note whether it slows down.

**Expected**

The MacBook Air gets the answer from the shared Mac Studio. Note any slowdown on the Mac Studio. Do not mark this step done without that note.

| Result | |
| Evidence | |
| Date | |
