# API package

The API package exposes the HTTP handlers for the service. Every handler validates its input
with a schema before touching the database, returns typed errors, and logs the request id.
Keep handlers thin: business logic belongs in the domain module next to them, and database
access goes through the repository layer so tests can swap it for an in-memory fake.
