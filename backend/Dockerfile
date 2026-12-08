FROM python:3.12-slim

WORKDIR /app

# Install project and test dependencies
COPY pyproject.toml .
RUN pip install --no-cache-dir ".[dev]"

COPY . .
RUN chmod +x /app/entrypoint.sh

EXPOSE 8000

ENTRYPOINT ["/app/entrypoint.sh"]
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000"]
