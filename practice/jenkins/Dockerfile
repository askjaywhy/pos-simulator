# Local Jenkins for the POS simulator (QA Lead test A4).
#   docker build -t pos-jenkins practice/jenkins
#   docker run -d --name pos-jenkins -p 8081:8080 -v jenkins_home:/var/jenkins_home pos-jenkins
# Port 8081 because the lab's Kafka UI already uses 8080.
FROM jenkins/jenkins:lts-jdk17

USER root
# Node 22 (same major as GitHub Actions) + curl for the health wait.
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl ca-certificates gnupg \
 && curl -fsSL https://deb.nodesource.com/setup_22.x | bash - \
 && apt-get install -y --no-install-recommends nodejs \
 && rm -rf /var/lib/apt/lists/*
USER jenkins

# Plugins the Jenkinsfile needs (Pipeline, Git, JUnit, Timestamper). "Install suggested plugins"
# in the setup wizard covers these too; preinstalling makes a fresh volume work.
RUN jenkins-plugin-cli --plugins workflow-aggregator git junit timestamper
