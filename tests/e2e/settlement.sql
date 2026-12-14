-- Isolated CI database only. Read through the API to verify public redaction.
INSERT INTO communities (id, name, prompt, config, "updatedAt")
VALUES ('ci-community', 'CI', 'regtest', '{}', now());
INSERT INTO transactions (id, "communityId", type, amount, backend, status, notes)
VALUES ('ci-settlement', 'ci-community', 'settlement', 100, 'cashu', 'pending',
        '{"saleId":"ci-sale","method":"cashu","invoice":"private-fixture","initiatedBy":"ci-initiator"}');
