------------------------------ MODULE ApplyLock ------------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Procs, Dead, Reuser, Mode

SamePid(a, b) == a = b \/ {a, b} = {Dead, Reuser}

(* --algorithm ApplyLock
variables
  path = Dead,
  breaker = "none",
  started = {},
  exited = {},
  dead = {Dead},
  holding = {},
  runState = "active",
  deleted = FALSE;

define
  Alive(t) == \E q \in started \ (dead \cup exited) : SamePid(q, t)
  SameHolder(a, b) == IF Mode = "token" THEN a = b ELSE a # "none" /\ b # "none" /\ SamePid(a, b)
end define;

fair process P \in Procs
variables attempt = 0, seen = "none";
begin
Start:
  started := started \cup {self};
Loop:
  while attempt < 2 do
    Rename:
      if path = "none" then
        path := self;
        goto Crit;
      end if;
    ReadPid:
      if path = "none" then
        attempt := attempt + 1;
        goto Loop;
      else
        seen := path;
      end if;
    CheckAlive:
      if Alive(seen) then
        goto Held;
      end if;
    TakeBreaker:
      if breaker = "none" then
        breaker := self;
      else
        goto Held;
      end if;
    Recheck:
      if SameHolder(path, seen) then
        path := "none";
      end if;
    DropBreaker:
      breaker := "none";
      attempt := attempt + 1;
  end while;
Held:
  exited := exited \cup {self};
  goto Done;
Crit:
  holding := holding \cup {self};
  either
    await runState = "active" /\ ~deleted;
    runState := "finalized";
  or
    await runState = "finalized" /\ ~deleted;
    runState := "applying";
  or
    await runState = "applying" /\ ~deleted;
    runState := "applied";
  or
    await runState = "applying" /\ ~deleted;
    runState := "partial";
  or
    await runState \in {"finalized", "applied"};
    deleted := TRUE;
  or
    skip;
  end either;
Leave:
  either
    if Mode = "token" then
      if path = self then path := "none"; end if;
    else
      path := "none";
    end if;
    holding := holding \ {self} || exited := exited \cup {self};
  or
    await dead = {Dead};
    dead := dead \cup {self} || holding := holding \ {self};
  end either;
end process;
end algorithm; *)
\* BEGIN TRANSLATION
\* END TRANSLATION

Mutex == Cardinality(holding) <= 1
ReleaseOwnLock == \A p \in Procs : (pc[p] = "Leave" /\ p \notin dead) => path = p
NoDeleteActiveOrApplying == deleted => (runState \in {"finalized", "applied"})
=============================================================================
