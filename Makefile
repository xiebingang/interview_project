.PHONY: up down build logs test ps

# Start all services in detached mode
up:
	docker compose up -d --build

# Stop and remove containers
down:
	docker compose down

# Stop and remove containers + volumes (clean reset)
clean:
	docker compose down -v

# View logs from API and worker
logs:
	docker compose logs -f api-1 api-2 worker mock-payment

# Run all automated tests against isolated Postgres & Redis in one command
test:
	docker compose -f docker-compose.test.yml up --build --abort-on-container-exit --exit-code-from test
	docker compose -f docker-compose.test.yml down -v

# Run only Phase 1 tests
test-phase1:
	docker compose -f docker-compose.test.yml run --rm test pytest -v -m phase1
	docker compose -f docker-compose.test.yml down -v

# Run only Phase 2 tests
test-phase2:
	docker compose -f docker-compose.test.yml run --rm test pytest -v -m phase2
	docker compose -f docker-compose.test.yml down -v

# Run only Phase 3 tests
test-phase3:
	docker compose -f docker-compose.test.yml run --rm test pytest -v -m phase3
	docker compose -f docker-compose.test.yml down -v

# Run only Phase 4 tests
test-phase4:
	docker compose -f docker-compose.test.yml run --rm test pytest -v -m phase4
	docker compose -f docker-compose.test.yml down -v

# Run only Phase 5 tests
test-phase5:
	docker compose -f docker-compose.test.yml run --rm test pytest -v -m phase5
	docker compose -f docker-compose.test.yml down -v

# Run k6 load tests (requires `make up` first)
loadtest-a:
	docker compose --profile loadtest run --rm k6 run --compatibility-mode=base /scripts/scenario_a_booking.js

loadtest-b:
	docker compose --profile loadtest run --rm k6 run --compatibility-mode=base /scripts/scenario_b_websocket.js

ps:
	docker compose ps
