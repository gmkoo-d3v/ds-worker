---------------------------- MODULE ApplyLockOld ----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS Procs, Dead

(* --algorithm ApplyLockOld
variables
  path = Dead,
  stale = [p \in Procs |-> "none"],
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
      if seen \in Procs then
        goto Held;
      end if;
    MoveAway:
      if path = "none" then
        attempt := attempt + 1;
        goto Loop;
      else
        stale[self] := path || path := "none";
      end if;
    Verify:
      if stale[self] # seen then
        PutBack:
          if path = "none" then
            path := stale[self] || stale[self] := "none";
          end if;
          goto Held;
      end if;
    DropStale:
      stale[self] := "none";
      attempt := attempt + 1;
  end while;
Held:
  goto Done;
Crit:
  holding := holding \cup {self};
Release:
  path := "none" || holding := holding \ {self};
end process;
end algorithm; *)
\* BEGIN TRANSLATION
VARIABLES path, stale, holding, pc, attempt, seen

vars == << path, stale, holding, pc, attempt, seen >>

ProcSet == (Procs)

Init == (* Global variables *)
        /\ path = Dead
        /\ stale = [p \in Procs |-> "none"]
        /\ holding = {}
        (* Process P *)
        /\ attempt = [self \in Procs |-> 0]
        /\ seen = [self \in Procs |-> "none"]
        /\ pc = [self \in ProcSet |-> "Loop"]

Loop(self) == /\ pc[self] = "Loop"
              /\ IF attempt[self] < 2
                    THEN /\ pc' = [pc EXCEPT ![self] = "Rename"]
                    ELSE /\ pc' = [pc EXCEPT ![self] = "Held"]
              /\ UNCHANGED << path, stale, holding, attempt, seen >>

Rename(self) == /\ pc[self] = "Rename"
                /\ IF path = "none"
                      THEN /\ path' = self
                           /\ pc' = [pc EXCEPT ![self] = "Crit"]
                      ELSE /\ pc' = [pc EXCEPT ![self] = "ReadPid"]
                           /\ path' = path
                /\ UNCHANGED << stale, holding, attempt, seen >>

ReadPid(self) == /\ pc[self] = "ReadPid"
                 /\ IF path = "none"
                       THEN /\ attempt' = [attempt EXCEPT ![self] = attempt[self] + 1]
                            /\ pc' = [pc EXCEPT ![self] = "Loop"]
                            /\ seen' = seen
                       ELSE /\ seen' = [seen EXCEPT ![self] = path]
                            /\ pc' = [pc EXCEPT ![self] = "CheckAlive"]
                            /\ UNCHANGED attempt
                 /\ UNCHANGED << path, stale, holding >>

CheckAlive(self) == /\ pc[self] = "CheckAlive"
                    /\ IF seen[self] \in Procs
                          THEN /\ pc' = [pc EXCEPT ![self] = "Held"]
                          ELSE /\ pc' = [pc EXCEPT ![self] = "MoveAway"]
                    /\ UNCHANGED << path, stale, holding, attempt, seen >>

MoveAway(self) == /\ pc[self] = "MoveAway"
                  /\ IF path = "none"
                        THEN /\ attempt' = [attempt EXCEPT ![self] = attempt[self] + 1]
                             /\ pc' = [pc EXCEPT ![self] = "Loop"]
                             /\ UNCHANGED << path, stale >>
                        ELSE /\ /\ path' = "none"
                                /\ stale' = [stale EXCEPT ![self] = path]
                             /\ pc' = [pc EXCEPT ![self] = "Verify"]
                             /\ UNCHANGED attempt
                  /\ UNCHANGED << holding, seen >>

Verify(self) == /\ pc[self] = "Verify"
                /\ IF stale[self] # seen[self]
                      THEN /\ pc' = [pc EXCEPT ![self] = "PutBack"]
                      ELSE /\ pc' = [pc EXCEPT ![self] = "DropStale"]
                /\ UNCHANGED << path, stale, holding, attempt, seen >>

PutBack(self) == /\ pc[self] = "PutBack"
                 /\ IF path = "none"
                       THEN /\ /\ path' = stale[self]
                               /\ stale' = [stale EXCEPT ![self] = "none"]
                       ELSE /\ TRUE
                            /\ UNCHANGED << path, stale >>
                 /\ pc' = [pc EXCEPT ![self] = "Held"]
                 /\ UNCHANGED << holding, attempt, seen >>

DropStale(self) == /\ pc[self] = "DropStale"
                   /\ stale' = [stale EXCEPT ![self] = "none"]
                   /\ attempt' = [attempt EXCEPT ![self] = attempt[self] + 1]
                   /\ pc' = [pc EXCEPT ![self] = "Loop"]
                   /\ UNCHANGED << path, holding, seen >>

Held(self) == /\ pc[self] = "Held"
              /\ pc' = [pc EXCEPT ![self] = "Done"]
              /\ UNCHANGED << path, stale, holding, attempt, seen >>

Crit(self) == /\ pc[self] = "Crit"
              /\ holding' = (holding \cup {self})
              /\ pc' = [pc EXCEPT ![self] = "Release"]
              /\ UNCHANGED << path, stale, attempt, seen >>

Release(self) == /\ pc[self] = "Release"
                 /\ /\ holding' = holding \ {self}
                    /\ path' = "none"
                 /\ pc' = [pc EXCEPT ![self] = "Done"]
                 /\ UNCHANGED << stale, attempt, seen >>

P(self) == Loop(self) \/ Rename(self) \/ ReadPid(self) \/ CheckAlive(self)
              \/ MoveAway(self) \/ Verify(self) \/ PutBack(self)
              \/ DropStale(self) \/ Held(self) \/ Crit(self)
              \/ Release(self)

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
ReleaseOwnLock == \A p \in Procs : pc[p] = "Release" => path = p
=============================================================================
