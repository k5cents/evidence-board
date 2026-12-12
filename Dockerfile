FROM python:3.13-slim
WORKDIR /app
COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt
COPY board.py ./
COPY web ./web
ENV BOARD_DATA=/data PYTHONUNBUFFERED=1
USER 8780:8780
EXPOSE 8780
HEALTHCHECK --interval=60s --timeout=5s CMD python -c "import urllib.request;urllib.request.urlopen('http://127.0.0.1:8780/healthz',timeout=4)"
CMD ["python", "board.py", "serve"]
