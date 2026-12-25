# Root commands

Approve a single command as root with Touch ID on your iPhone, instead of giving an agent your `sudo` password.

This needs an iPhone with Touch ID and [the root checker](#what-the-machine-needs) on the machine. Where the checker isn't installed, agents aren't offered this and everything works as before.

## Set up your iPhone

1. Open **Settings → Root commands** in the mobile app and tap **Set up**.
2. Tap **Show the command**. Run the line in a terminal on your own laptop, or at the machine's own screen. Don't run it in a shell that is already open on the machine: an agent could have changed what `sudo` means there.
3. Compare the whole fingerprint in the terminal with the one on your iPhone. Type `yes` only if they are the same.
4. Back on your iPhone, tap **Continue**. Compare the machine's id with the one in the terminal, then confirm.

The machine gets a new id with every setup, so setting up again later takes the same steps.

If you add or remove a fingerprint on the iPhone, its key stops working. The app says so and offers to set it up again.

## When an agent asks

A card appears in the thread. On the iPhone, tap **Review**. The sheet shows the machine, the exact command, and what else you are signing. The thread's name and the agent's reason stand apart, because nobody has checked them. **Approve with Touch ID** becomes available once the whole command has been on screen.

- **Cancel** on the sheet decides nothing. The card keeps waiting.
- **Decline** on the card is a no. Agents can't ask for the same command again for 10 minutes.
- A request ends after 10 minutes, when you stop the agent or send it a message, and when T3 Code restarts.

Other apps show the card too. You can decline there, but only the iPhone can approve.

The machine runs exactly the approved command, for up to 5 minutes, and the agent gets its output. If the connection breaks after you approved, the card says that it isn't known whether the command ran. The machine's log has the answer.

## What the machine needs

The root checker is a separate program that an administrator installs as root. It decides which commands can be asked for, checks your iPhone's signature and runs the command. T3 Code only carries the messages.

`sudo` with your password keeps working, and it is the way in if you lose your iPhone.

## Remove an iPhone

Tap **Remove** in **Settings → Root commands**. To take the key away on the machine as well, which also works without the iPhone, run this there:

```sh
/usr/bin/sudo /usr/local/bin/rat-sudo forget
```
