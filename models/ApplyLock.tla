------------------------------ MODULE ApplyLock ------------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Procs, Dead

(* --algorithm ApplyLock
variables
  path = Dead,
  breaker = "none",
  dead = {Dead},
  holding = {};

fair process P \in Procs
variables attempt = 0, seen = "none";
begin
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
      if seen \notin dead then
        goto Held;
      end if;
    TakeBreaker:
      if breaker = "none" then
        breaker := self;
      else
        goto Held;
      end if;
    Recheck:
      if path = seen then
        path := "none";
      end if;
    DropBreaker:
      breaker := "none";
      attempt := attempt + 1;
  end while;
Held:
  goto Done;
Crit:
  holding := holding \cup {self};
Leave:
  either
    path := "none" || holding := holding \ {self};
  or
    await dead = {Dead};
    dead := dead \cup {self} || holding := holding \ {self};
  end either;
end process;
end algorithm; *)
\* BEGIN TRANSLATION
VARIABLES path, breaker, dead, holding, pc, attempt, seen

vars == << path, breaker, dead, holding, pc, attempt, seen >>

ProcSet == (Procs)

Init == (* Global variables *)
        /\ path = Dead
        /\ breaker = "none"
        /\ dead = {Dead}
        /\ holding = {}
        (* Process P *)
        /\ attempt = [self \in Procs |-> 0]
        /\ seen = [self \in Procs |-> "none"]
        /\ pc = [self \in ProcSet |-> "Loop"]

Loop(self) == /\ pc[self] = "Loop"
              /\ IF attempt[self] < 2
                    THEN /\ pc' = [pc EXCEPT ![self] = "Rename"]
                    ELSE /\ pc' = [pc EXCEPT ![self] = "Held"]
              /\ UNCHANGED << path, breaker, dead, holding, attempt, seen >>

Rename(self) == /\ pc[self] = "Rename"
                /\ IF path = "none"
                      THEN /\ path' = self
                           /\ pc' = [pc EXCEPT ![self] = "Crit"]
                      ELSE /\ pc' = [pc EXCEPT ![self] = "ReadPid"]
                           /\ path' = path
                /\ UNCHANGED << breaker, dead, holding, attempt, seen >>

ReadPid(self) == /\ pc[self] = "ReadPid"
                 /\ IF path = "none"
                       THEN /\ attempt' = [attempt EXCEPT ![self] = attempt[self] + 1]
                            /\ pc' = [pc EXCEPT ![self] = "Loop"]
                            /\ seen' = seen
                       ELSE /\ seen' = [seen EXCEPT ![self] = path]
                            /\ pc' = [pc EXCEPT ![self] = "CheckAlive"]
                            /\ UNCHANGED attempt
                 /\ UNCHANGED << path, breaker, dead, holding >>

CheckAlive(self) == /\ pc[self] = "CheckAlive"
                    /\ IF seen[self] \notin dead
                          THEN /\ pc' = [pc EXCEPT ![self] = "Held"]
                          ELSE /\ pc' = [pc EXCEPT ![self] = "TakeBreaker"]
                    /\ UNCHANGED << path, breaker, dead, holding, attempt, 
                                    seen >>

TakeBreaker(self) == /\ pc[self] = "TakeBreaker"
                     /\ IF breaker = "none"
                           THEN /\ breaker' = self
                                /\ pc' = [pc EXCEPT ![self] = "Recheck"]
                           ELSE /\ pc' = [pc EXCEPT ![self] = "Held"]
                                /\ UNCHANGED breaker
                     /\ UNCHANGED << path, dead, holding, attempt, seen >>

Recheck(self) == /\ pc[self] = "Recheck"
                 /\ IF path = seen[self]
                       THEN /\ path' = "none"
                       ELSE /\ TRUE
                            /\ path' = path
                 /\ pc' = [pc EXCEPT ![self] = "DropBreaker"]
                 /\ UNCHANGED << breaker, dead, holding, attempt, seen >>

DropBreaker(self) == /\ pc[self] = "DropBreaker"
                     /\ breaker' = "none"
                     /\ attempt' = [attempt EXCEPT ![self] = attempt[self] + 1]
                     /\ pc' = [pc EXCEPT ![self] = "Loop"]
                     /\ UNCHANGED << path, dead, holding, seen >>

Held(self) == /\ pc[self] = "Held"
              /\ pc' = [pc EXCEPT ![self] = "Done"]
              /\ UNCHANGED << path, breaker, dead, holding, attempt, seen >>

Crit(self) == /\ pc[self] = "Crit"
              /\ holding' = (holding \cup {self})
              /\ pc' = [pc EXCEPT ![self] = "Leave"]
              /\ UNCHANGED << path, breaker, dead, attempt, seen >>

Leave(self) == /\ pc[self] = "Leave"
               /\ \/ /\ /\ holding' = holding \ {self}
                        /\ path' = "none"
                     /\ dead' = dead
                  \/ /\ dead = {Dead}
                     /\ /\ dead' = (dead \cup {self})
                        /\ holding' = holding \ {self}
                     /\ path' = path
               /\ pc' = [pc EXCEPT ![self] = "Done"]
               /\ UNCHANGED << breaker, attempt, seen >>

P(self) == Loop(self) \/ Rename(self) \/ ReadPid(self) \/ CheckAlive(self)
              \/ TakeBreaker(self) \/ Recheck(self) \/ DropBreaker(self)
              \/ Held(self) \/ Crit(self) \/ Leave(self)

(* Allow infinite stuttering to prevent deadlock on termination. *)
Terminating == /\ \A self \in ProcSet: pc[self] = "Done"
               /\ UNCHANGED vars

Next == (\E self \in Procs: P(self))
           \/ Terminating

Spec == /\ Init /\ [][Next]_vars
        /\ \A self \in Procs : WF_vars(P(self))

Termination == <>(\A self \in ProcSet: pc[self] = "Done")

\* END TRANSLATION

Mutex == Cardinality(holding) <= 1
ReleaseOwnLock == \A p \in Procs : (pc[p] = "Leave" /\ p \notin dead) => path = p
=============================================================================
