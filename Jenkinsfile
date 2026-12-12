// Jenkins pipeline for the POS simulator: start the backend, run the Postman/Newman API suite,
// publish JUnit results. Same suite as the GitHub Actions "newman" job.
//
// Local Jenkins: see practice/jenkins/Dockerfile. Job type: Pipeline, "Pipeline script from SCM",
// repo https://github.com/askjaywhy/pos-simulator.git, branch main, script path Jenkinsfile.
//
// SIM_NOW (build parameter) pins the simulator clock. Leave it empty for a normal (green) build.
// Set it to 2099-01-01T00:00:00Z to make a deliberate red build: the test cards expire in
// December of (year + 2) (TEST_EXP rule, backend/test-expiry.js, computed from the real clock),
// so every approval row fails with DE39 54 while declines and negatives still pass.
pipeline {
  agent any

  parameters {
    string(name: 'SIM_NOW', defaultValue: '', description: 'Optional ISO timestamp to pin the simulator clock. Empty = real clock.')
  }

  options {
    timeout(time: 15, unit: 'MINUTES')
    timestamps()
    buildDiscarder(logRotator(numToKeepStr: '20'))
  }

  stages {
    stage('Checkout') {
      steps { checkout scm }
    }

    stage('Install backend') {
      steps {
        dir('backend') { sh 'npm ci' }
      }
    }

    stage('Start backend') {
      steps {
        // JENKINS_NODE_COOKIE keeps the server alive after this sh step ends.
        sh '''
          cd backend
          if [ -n "$SIM_NOW" ]; then export SIM_NOW; else unset SIM_NOW; fi
          JENKINS_NODE_COOKIE=dontKillMe nohup node server.js > ../backend.log 2>&1 &
          echo $! > ../backend.pid
          cd ..
          for i in $(seq 1 30); do
            if curl -sf http://localhost:3001/api/health > /dev/null; then echo "Backend up"; exit 0; fi
            sleep 1
          done
          echo "Backend did not start"; cat backend.log; exit 1
        '''
      }
    }

    stage('API tests (Newman)') {
      steps {
        dir('tests') { sh 'npm run test:newman' }
      }
    }
  }

  post {
    always {
      junit testResults: 'postman/results/*.xml', allowEmptyResults: true
      archiveArtifacts artifacts: 'backend.log, postman/results/*.xml', allowEmptyArchive: true
      // Stop only the backend this build started.
      sh 'if [ -f backend.pid ]; then kill "$(cat backend.pid)" 2>/dev/null || true; rm -f backend.pid; fi'
    }
  }
}
