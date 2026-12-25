# Spec Delta

## Purpose

Define the guest-only mobile recording behavior for an existing Cozytrack studio while preserving host authority and locally recoverable participant audio.

## ADDED Requirements

### Requirement: Guest-only mobile admission
The system SHALL let an authenticated guest use a mobile client to join an existing authorized session and SHALL not grant that client host authority over session creation, invitations, take start/stop, or finalization.

#### Scenario: Guest joins an authorized existing session
- **WHEN** a guest completes the session's accepted authentication flow on mobile
- **THEN** the client can obtain room admission and session state for that session
- **AND** the client identifies as that guest to room and recording-status services

#### Scenario: Guest has no recording-control authority
- **WHEN** a mobile guest attempts a host-only take mutation
- **THEN** the server rejects the request
- **AND** the mobile client does not present the mutation as an available guest action

### Requirement: Host-controlled guest capture
The mobile client SHALL start and stop only its own local capture in response to the authoritative hosted recording lifecycle and SHALL not create, stop, or replace the session recording take.

#### Scenario: Host starts a take while a mobile guest is connected
- **WHEN** the desktop host creates a take and broadcasts a valid recording-start control
- **THEN** the mobile guest creates or resumes only its own track/segment for that take
- **AND** the guest reports its resulting recording status

#### Scenario: Host stops a take
- **WHEN** the authoritative take becomes stopped or the mobile guest receives a valid recording-stop control
- **THEN** the mobile client stops local capture and finalizes or retains its own recording for recovery
- **AND** it does not stop any other participant's capture

### Requirement: Durable local guest recording
Before relying on remote completion, the mobile client SHALL durably retain its captured recording and recovery metadata locally. It SHALL retain recoverable local audio until the corresponding final artifact is accepted by the recording service or the guest explicitly discards it.

#### Scenario: Upload fails after local capture
- **WHEN** a mobile guest loses connectivity during upload or finalization
- **THEN** the local recording remains discoverable for retry after connectivity returns
- **AND** the client does not report the track as complete solely because local capture ended

#### Scenario: Mobile process restarts with a recoverable recording
- **WHEN** the mobile client restarts with an unfinished locally retained recording
- **THEN** it identifies the recoverable recording and offers or performs the defined recovery path
- **AND** it preserves the recording's session, track, segment, and take association

### Requirement: Active-take reconciliation
After joining or reconnecting, the mobile guest SHALL reconcile with the authoritative session recording state. It SHALL resume only an active take it has not already captured and SHALL use a new segment associated with that take.

#### Scenario: Guest rejoins during an active take
- **WHEN** a mobile guest reconnects and the server reports an active take
- **THEN** the client starts one new segment associated with that take
- **AND** it does not create a new take

#### Scenario: Guest rejoins after the host stopped
- **WHEN** a mobile guest reconnects and the server reports no active take
- **THEN** the client does not restart recording from a stale room control message

### Requirement: Feasibility evidence before expansion
The mobile pilot SHALL not be represented as production mobile recording support until it demonstrates accepted recording artifacts, durable recovery after interruption, authenticated guest operation, and safe simultaneous local recording and room audio on the target Android device set.

#### Scenario: Pilot evidence is incomplete
- **WHEN** any required artifact, recovery, authentication, or audio-ownership validation has not passed
- **THEN** the mobile client remains a feasibility pilot
- **AND** product documentation does not claim unsupported background, lock-screen, or iOS recording behavior

#### Scenario: Pilot artifact completes through the existing service
- **WHEN** a mobile guest finishes a representative recording under the pilot
- **THEN** its final artifact is accepted by the existing upload completion flow
- **AND** the resulting participant track is available through the normal session workflow
