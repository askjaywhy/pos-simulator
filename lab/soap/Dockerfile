FROM python:3.12-slim
WORKDIR /app
COPY iso8583.py server.py CardServicing.wsdl ./
COPY tests ./tests
# Unit + in-process service tests must pass for the image to build (standard library only)
RUN python -m unittest discover -s tests
EXPOSE 3003
ENV PYTHONUNBUFFERED=1
CMD ["python", "server.py"]
