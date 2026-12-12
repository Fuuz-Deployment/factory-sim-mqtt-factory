Put server.crt, server.key and ca.crt here for mosquitto-tls.conf. Files here are gitignored.
They are copied into the local broker image (plant-sim/mqtt-broker), so rebuild after adding them:
docker compose up -d --build mqtt-broker
