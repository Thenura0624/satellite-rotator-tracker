/*
 ============================================================
 ESP32 MINI SATELLITE ANTENNA ROTATOR
 ============================================================

 AZIMUTH:
   0 - 360 degrees
   Home switch = GPIO17

 ELEVATION:
   0 - 90 degrees
   Home 0°     = GPIO16
   Limit 90°   = GPIO4

 MOTOR DRIVERS:
   2 x A4988

 ============================================================
 PINS
 ============================================================

 ELEVATION
   STEP = GPIO27
   DIR  = GPIO26
   EN   = GPIO13

 AZIMUTH
   STEP = GPIO33
   DIR  = GPIO32
   EN   = GPIO14

 LIMIT SWITCHES
   EL HOME = GPIO16
   EL 90   = GPIO4
   AZ HOME = GPIO17

 ============================================================
 IMPORTANT
 ============================================================

 LIMIT SWITCH:
   LOW  = PRESSED
   HIGH = RELEASED

 MOTOR ENABLE:
   LOW = ENABLED
   HIGH = DISABLED

 ============================================================
*/

#include <WiFi.h>
#include <WebServer.h>

// ============================================================
// WIFI
// ============================================================

const char* WIFI_SSID = "ZTE Blade V30 Vita";
const char* WIFI_PASSWORD = "868724347495";

WebServer server(80);

// ============================================================
// ELEVATION PINS
// ============================================================

#define EL_STEP_PIN 27
#define EL_DIR_PIN  26
#define EL_EN_PIN   13

#define EL_HOME_PIN 16
#define EL_90_PIN   4

// ============================================================
// AZIMUTH PINS
// ============================================================

#define AZ_STEP_PIN 33
#define AZ_DIR_PIN  32
#define AZ_EN_PIN   14

#define AZ_HOME_PIN 17

// ============================================================
// LIMIT SWITCH
// ============================================================

#define SWITCH_PRESSED LOW

// ============================================================
// MOTOR DIRECTIONS
// ============================================================
//
// Change these if a motor moves opposite to expected.
//

bool EL_UP_DIRECTION = HIGH;
bool AZ_CW_DIRECTION = HIGH;

// ============================================================
// MOTOR SPEED
// ============================================================

const unsigned int STEP_DELAY_US = 1500;

// Slower calibration speed
const unsigned int CAL_STEP_DELAY_US = 2500;

// ============================================================
// SAFETY LIMITS
// ============================================================

const long MAX_EL_CAL_STEPS = 20000;
const long MAX_AZ_CAL_STEPS = 30000;

const long BACKOFF_STEPS = 100;

// ============================================================
// POSITION
// ============================================================

long azSteps = 0;
long elSteps = 0;

// ============================================================
// CALIBRATION
// ============================================================

long azFullRotationSteps = 0;
long el90Steps = 0;

float azStepsPerDegree = 0;
float elStepsPerDegree = 0;

bool calibrated = false;
bool homed = false;
bool calibrationRunning = false;

// ============================================================
// MOVEMENT
// ============================================================

bool azMoving = false;
bool elMoving = false;

long azTargetSteps = 0;
long elTargetSteps = 0;

float azTargetAngle = 0;
float elTargetAngle = 0;

// ============================================================
// STATUS
// ============================================================

bool stopFlag = false;
bool locked = true;

String statusMessage = "Waiting";

// ============================================================
// SWITCH FUNCTIONS
// ============================================================

bool elHomePressed()
{
  return digitalRead(EL_HOME_PIN) == SWITCH_PRESSED;
}

bool el90Pressed()
{
  return digitalRead(EL_90_PIN) == SWITCH_PRESSED;
}

bool azHomePressed()
{
  return digitalRead(AZ_HOME_PIN) == SWITCH_PRESSED;
}

// ============================================================
// MOTOR ENABLE
// ============================================================

void enableMotors()
{
  digitalWrite(AZ_EN_PIN, LOW);
  digitalWrite(EL_EN_PIN, LOW);
}

void disableMotors()
{
  digitalWrite(AZ_EN_PIN, HIGH);
  digitalWrite(EL_EN_PIN, HIGH);
}

// ============================================================
// STEP
// ============================================================

void stepMotor(int stepPin, unsigned int delayTime)
{
  digitalWrite(stepPin, HIGH);

  delayMicroseconds(5);

  digitalWrite(stepPin, LOW);

  delayMicroseconds(delayTime);
}

// ============================================================
// SERIAL SWITCH STATUS
// ============================================================

void printSwitchStatus()
{
  Serial.println();
  Serial.println("--------- LIMIT SWITCHES ---------");

  Serial.print("EL HOME GPIO16 : ");
  Serial.println(elHomePressed() ? "PRESSED" : "RELEASED");

  Serial.print("EL 90 GPIO4    : ");
  Serial.println(el90Pressed() ? "PRESSED" : "RELEASED");

  Serial.print("AZ HOME GPIO17 : ");
  Serial.println(azHomePressed() ? "PRESSED" : "RELEASED");

  Serial.println("----------------------------------");
}

// ============================================================
// CHECK SWITCHES BEFORE CALIBRATION
// ============================================================

bool checkSwitches()
{
  Serial.println();
  Serial.println("Checking limit switches...");

  printSwitchStatus();

  if (elHomePressed())
  {
    Serial.println("WARNING: EL HOME already pressed");
  }

  if (el90Pressed())
  {
    Serial.println("WARNING: EL 90 already pressed");
  }

  if (azHomePressed())
  {
    Serial.println("WARNING: AZ HOME already pressed");
  }

  return true;
}

// ============================================================
// MOVE BACK FROM EL HOME
// ============================================================

bool backoffELHome()
{
  Serial.println("EL: backing away from HOME");

  digitalWrite(EL_DIR_PIN, EL_UP_DIRECTION);

  for (long i = 0; i < BACKOFF_STEPS; i++)
  {
    stepMotor(
      EL_STEP_PIN,
      CAL_STEP_DELAY_US
    );
  }

  return true;
}

// ============================================================
// FIND EL HOME
// ============================================================

bool findELHome()
{
  Serial.println();
  Serial.println("EL CALIBRATION");
  Serial.println("Searching for 0 degree HOME...");

  digitalWrite(EL_DIR_PIN, !EL_UP_DIRECTION);

  long count = 0;

  while (!elHomePressed())
  {
    stepMotor(
      EL_STEP_PIN,
      CAL_STEP_DELAY_US
    );

    count++;

    if (count >= MAX_EL_CAL_STEPS)
    {
      Serial.println();
      Serial.println("ERROR:");
      Serial.println("EL HOME switch was NOT found.");

      statusMessage =
        "EL HOME calibration failed";

      return false;
    }
  }

  Serial.print("EL HOME found after ");
  Serial.print(count);
  Serial.println(" steps");

  elSteps = 0;

  return true;
}

// ============================================================
// FIND EL 90
// ============================================================

bool findEL90()
{
  Serial.println();
  Serial.println("Searching for EL 90 degree switch...");

  digitalWrite(EL_DIR_PIN, EL_UP_DIRECTION);

  long count = 0;

  while (!el90Pressed())
  {
    stepMotor(
      EL_STEP_PIN,
      CAL_STEP_DELAY_US
    );

    count++;

    if (count >= MAX_EL_CAL_STEPS)
    {
      Serial.println();
      Serial.println("ERROR:");
      Serial.println("EL 90 degree switch was NOT found.");

      statusMessage =
        "EL 90 calibration failed";

      return false;
    }
  }

  el90Steps = count;

  Serial.print("EL 90 found.");
  Serial.print(" Steps = ");
  Serial.println(el90Steps);

  elStepsPerDegree =
    (float)el90Steps / 90.0;

  Serial.print("EL steps/degree = ");
  Serial.println(elStepsPerDegree, 4);

  return true;
}

// ============================================================
// RETURN EL HOME
// ============================================================

bool returnELHome()
{
  Serial.println();
  Serial.println("Returning EL to HOME...");

  digitalWrite(EL_DIR_PIN, !EL_UP_DIRECTION);

  long count = 0;

  while (!elHomePressed())
  {
    stepMotor(
      EL_STEP_PIN,
      CAL_STEP_DELAY_US
    );

    count++;

    if (count >= MAX_EL_CAL_STEPS)
    {
      Serial.println("ERROR: Could not return EL HOME");

      statusMessage =
        "EL return home failed";

      return false;
    }
  }

  elSteps = 0;

  Serial.println("EL HOME restored.");

  return true;
}

// ============================================================
// ELEVATION CALIBRATION
// ============================================================

bool calibrateElevation()
{
  Serial.println();
  Serial.println("================================");
  Serial.println(" ELEVATION CALIBRATION");
  Serial.println("================================");

  // ----------------------------------------------------------
  // Find home
  // ----------------------------------------------------------

  if (!findELHome())
  {
    return false;
  }

  // ----------------------------------------------------------
  // Back away
  // ----------------------------------------------------------

  backoffELHome();

  // ----------------------------------------------------------
  // Find 90°
  // ----------------------------------------------------------

  if (!findEL90())
  {
    return false;
  }

  // ----------------------------------------------------------
  // Return home
  // ----------------------------------------------------------

  if (!returnELHome())
  {
    return false;
  }

  Serial.println();
  Serial.println("Elevation calibration SUCCESS.");

  return true;
}

// ============================================================
// BACKOFF AZ HOME
// ============================================================

bool backoffAZHome()
{
  Serial.println("AZ: backing away from HOME");

  digitalWrite(AZ_DIR_PIN, AZ_CW_DIRECTION);

  for (long i = 0; i < BACKOFF_STEPS; i++)
  {
    stepMotor(
      AZ_STEP_PIN,
      CAL_STEP_DELAY_US
    );
  }

  return true;
}

// ============================================================
// FIND AZ HOME
// ============================================================

bool findAZHome()
{
  Serial.println();
  Serial.println("AZ CALIBRATION");
  Serial.println("Searching for 0 degree HOME...");

  digitalWrite(AZ_DIR_PIN, !AZ_CW_DIRECTION);

  long count = 0;

  while (!azHomePressed())
  {
    stepMotor(
      AZ_STEP_PIN,
      CAL_STEP_DELAY_US
    );

    count++;

    if (count >= MAX_AZ_CAL_STEPS)
    {
      Serial.println();
      Serial.println("ERROR:");
      Serial.println("AZ HOME switch was NOT found.");

      statusMessage =
        "AZ HOME calibration failed";

      return false;
    }
  }

  Serial.print("AZ HOME found after ");
  Serial.print(count);
  Serial.println(" steps");

  azSteps = 0;

  return true;
}

// ============================================================
// FIND AZ FULL REVOLUTION
// ============================================================

bool findAZFullRotation()
{
  Serial.println();
  Serial.println("Searching for one complete AZ revolution...");

  // We are currently pressing HOME.
  // Move away until released.

  digitalWrite(AZ_DIR_PIN, AZ_CW_DIRECTION);

  long releaseCount = 0;

  while (azHomePressed())
  {
    stepMotor(
      AZ_STEP_PIN,
      CAL_STEP_DELAY_US
    );

    releaseCount++;

    if (releaseCount > BACKOFF_STEPS * 3)
    {
      Serial.println(
        "ERROR: AZ HOME did not release."
      );

      statusMessage =
        "AZ HOME release failed";

      return false;
    }
  }

  Serial.println("AZ HOME released.");

  // ----------------------------------------------------------
  // Now rotate until HOME is pressed again
  // ----------------------------------------------------------

  long count = 0;

  while (!azHomePressed())
  {
    stepMotor(
      AZ_STEP_PIN,
      CAL_STEP_DELAY_US
    );

    count++;

    if (count >= MAX_AZ_CAL_STEPS)
    {
      Serial.println();
      Serial.println("ERROR:");
      Serial.println(
        "AZ HOME was not detected after full rotation."
      );

      statusMessage =
        "AZ rotation calibration failed";

      return false;
    }
  }

  azFullRotationSteps =
    count + releaseCount;

  Serial.print("AZ revolution steps = ");
  Serial.println(azFullRotationSteps);

  azStepsPerDegree =
    (float)azFullRotationSteps / 360.0;

  Serial.print("AZ steps/degree = ");
  Serial.println(azStepsPerDegree, 4);

  return true;
}

// ============================================================
// RETURN AZ HOME
// ============================================================

bool returnAZHome()
{
  Serial.println();
  Serial.println("Returning AZ to HOME...");

  // Currently at HOME
  azSteps = 0;

  Serial.println("AZ HOME restored.");

  return true;
}

// ============================================================
// AZIMUTH CALIBRATION
// ============================================================

bool calibrateAzimuth()
{
  Serial.println();
  Serial.println("================================");
  Serial.println(" AZIMUTH CALIBRATION");
  Serial.println("================================");

  // ----------------------------------------------------------
  // Find HOME
  // ----------------------------------------------------------

  if (!findAZHome())
  {
    return false;
  }

  // ----------------------------------------------------------
  // Back off HOME
  // ----------------------------------------------------------

  backoffAZHome();

  // ----------------------------------------------------------
  // Find full revolution
  // ----------------------------------------------------------

  if (!findAZFullRotation())
  {
    return false;
  }

  // ----------------------------------------------------------
  // Return HOME
  // ----------------------------------------------------------

  if (!returnAZHome())
  {
    return false;
  }

  azSteps = 0;

  Serial.println();
  Serial.println("Azimuth calibration SUCCESS.");

  return true;
}

// ============================================================
// FULL CALIBRATION
// ============================================================

bool calibrateSystem()
{
  if (calibrationRunning)
  {
    Serial.println("Calibration already running.");
    return false;
  }

  calibrationRunning = true;

  calibrated = false;
  homed = false;
  stopFlag = false;

  enableMotors();

  Serial.println();
  Serial.println();
  Serial.println("################################");
  Serial.println("# STARTING FULL CALIBRATION    #");
  Serial.println("################################");

  printSwitchStatus();

  // ----------------------------------------------------------
  // Elevation
  // ----------------------------------------------------------

  if (!calibrateElevation())
  {
    calibrationRunning = false;

    enableMotors();

    Serial.println();
    Serial.println("################################");
    Serial.println("# CALIBRATION FAILED: ELEVATION");
    Serial.println("################################");

    return false;
  }

  // ----------------------------------------------------------
  // Azimuth
  // ----------------------------------------------------------

  if (!calibrateAzimuth())
  {
    calibrationRunning = false;

    enableMotors();

    Serial.println();
    Serial.println("################################");
    Serial.println("# CALIBRATION FAILED: AZIMUTH");
    Serial.println("################################");

    return false;
  }

  // ----------------------------------------------------------
  // Finished
  // ----------------------------------------------------------

  azSteps = 0;
  elSteps = 0;

  calibrated = true;
  homed = true;

  locked = true;

  enableMotors();

  calibrationRunning = false;

  statusMessage =
    "Calibration successful";

  Serial.println();
  Serial.println("################################");
  Serial.println("# CALIBRATION SUCCESS           #");
  Serial.println("################################");

  Serial.print("AZ total steps = ");
  Serial.println(azFullRotationSteps);

  Serial.print("AZ steps/degree = ");
  Serial.println(azStepsPerDegree, 4);

  Serial.print("EL 90 steps = ");
  Serial.println(el90Steps);

  Serial.print("EL steps/degree = ");
  Serial.println(elStepsPerDegree, 4);

  Serial.println();

  return true;
}

// ============================================================
// ANGLE TO STEPS
// ============================================================

long azAngleToSteps(float angle)
{
  if (angle < 0)
    angle = 0;

  if (angle > 360)
    angle = 360;

  return round(
    angle * azStepsPerDegree
  );
}

long elAngleToSteps(float angle)
{
  if (angle < 0)
    angle = 0;

  if (angle > 90)
    angle = 90;

  return round(
    angle * elStepsPerDegree
  );
}

// ============================================================
// CURRENT ANGLES
// ============================================================

float getAzAngle()
{
  if (azStepsPerDegree <= 0)
    return 0;

  float angle =
    azSteps / azStepsPerDegree;

  while (angle < 0)
    angle += 360;

  while (angle >= 360)
    angle -= 360;

  return angle;
}

float getElAngle()
{
  if (elStepsPerDegree <= 0)
    return 0;

  float angle =
    elSteps / elStepsPerDegree;

  if (angle < 0)
    angle = 0;

  if (angle > 90)
    angle = 90;

  return angle;
}

// ============================================================
// START AZ
// ============================================================

void startAZ(float targetAngle)
{
  if (!calibrated)
  {
    statusMessage =
      "Not calibrated";

    return;
  }

  if (stopFlag)
    return;

  if (targetAngle < 0)
    targetAngle = 0;

  if (targetAngle > 360)
    targetAngle = 360;

  azTargetAngle = targetAngle;

  azTargetSteps =
    azAngleToSteps(targetAngle);

  long difference =
    azTargetSteps - azSteps;

  // ----------------------------------------------------------
  // Shortest path
  // ----------------------------------------------------------

  if (difference > azFullRotationSteps / 2)
  {
    difference -= azFullRotationSteps;
  }

  if (difference < -azFullRotationSteps / 2)
  {
    difference += azFullRotationSteps;
  }

  if (difference >= 0)
  {
    digitalWrite(
      AZ_DIR_PIN,
      AZ_CW_DIRECTION
    );
  }
  else
  {
    digitalWrite(
      AZ_DIR_PIN,
      !AZ_CW_DIRECTION
    );
  }

  azMoving = true;

  locked = false;

  enableMotors();
}

// ============================================================
// START EL
// ============================================================

void startEL(float targetAngle)
{
  if (!calibrated)
  {
    statusMessage =
      "Not calibrated";

    return;
  }

  if (stopFlag)
    return;

  if (targetAngle < 0)
    targetAngle = 0;

  if (targetAngle > 90)
    targetAngle = 90;

  elTargetAngle = targetAngle;

  elTargetSteps =
    elAngleToSteps(targetAngle);

  if (elTargetSteps > elSteps)
  {
    digitalWrite(
      EL_DIR_PIN,
      EL_UP_DIRECTION
    );
  }
  else
  {
    digitalWrite(
      EL_DIR_PIN,
      !EL_UP_DIRECTION
    );
  }

  elMoving = true;

  locked = false;

  enableMotors();
}

// ============================================================
// UPDATE AZ
// ============================================================

void updateAZ()
{
  if (!azMoving)
    return;

  long difference =
    azTargetSteps - azSteps;

  // ----------------------------------------------------------
  // Shortest-path correction
  // ----------------------------------------------------------

  if (difference > azFullRotationSteps / 2)
  {
    difference -= azFullRotationSteps;
  }

  if (difference < -azFullRotationSteps / 2)
  {
    difference += azFullRotationSteps;
  }

  if (abs(difference) <= 1)
  {
    azMoving = false;

    return;
  }

  bool direction =
    digitalRead(AZ_DIR_PIN);

  stepMotor(
    AZ_STEP_PIN,
    STEP_DELAY_US
  );

  if (direction == AZ_CW_DIRECTION)
  {
    azSteps++;

    if (azSteps >= azFullRotationSteps)
      azSteps = 0;
  }
  else
  {
    azSteps--;

    if (azSteps < 0)
      azSteps =
        azFullRotationSteps - 1;
  }
}

// ============================================================
// UPDATE EL
// ============================================================

void updateEL()
{
  if (!elMoving)
    return;

  if (elSteps <= 0 &&
      digitalRead(EL_DIR_PIN) != EL_UP_DIRECTION)
  {
    if (elHomePressed())
    {
      elSteps = 0;
      elMoving = false;
      return;
    }
  }

  if (elSteps >= el90Steps &&
      digitalRead(EL_DIR_PIN) == EL_UP_DIRECTION)
  {
    if (el90Pressed())
    {
      elSteps = el90Steps;
      elMoving = false;
      return;
    }
  }

  long difference =
    elTargetSteps - elSteps;

  if (abs(difference) <= 1)
  {
    elSteps =
      elTargetSteps;

    elMoving = false;

    return;
  }

  bool direction =
    digitalRead(EL_DIR_PIN);

  // ----------------------------------------------------------
  // Safety switches
  // ----------------------------------------------------------

  if (direction == EL_UP_DIRECTION)
  {
    if (el90Pressed())
    {
      elSteps = el90Steps;
      elMoving = false;

      statusMessage =
        "EL 90 degree limit reached";

      return;
    }
  }
  else
  {
    if (elHomePressed())
    {
      elSteps = 0;
      elMoving = false;

      statusMessage =
        "EL HOME reached";

      return;
    }
  }

  stepMotor(
    EL_STEP_PIN,
    STEP_DELAY_US
  );

  if (direction == EL_UP_DIRECTION)
  {
    elSteps++;
  }
  else
  {
    elSteps--;
  }
}

// ============================================================
// UPDATE BOTH MOTORS
// ============================================================

void updateMotors()
{
  if (stopFlag)
    return;

  /*
     IMPORTANT:

     AZ and EL are updated separately.

     Therefore both motors can move
     at the same time.
  */

  updateAZ();
  updateEL();

  if (!azMoving && !elMoving)
  {
    locked = true;

    enableMotors();
  }
}

// ============================================================
// JSON STATUS
// ============================================================

String makeJSON()
{
  String json = "{";

  json += "\"az\":";
  json += String(getAzAngle(), 2);

  json += ",\"el\":";
  json += String(getElAngle(), 2);

  json += ",\"azSteps\":";
  json += String(azSteps);

  json += ",\"elSteps\":";
  json += String(elSteps);

  json += ",\"azCalibrationSteps\":";
  json += String(azFullRotationSteps);

  json += ",\"elCalibrationSteps\":";
  json += String(el90Steps);

  json += ",\"azMoving\":";
  json += azMoving ? "true" : "false";

  json += ",\"elMoving\":";
  json += elMoving ? "true" : "false";

  json += ",\"calibrated\":";
  json += calibrated ? "true" : "false";

  json += ",\"homed\":";
  json += homed ? "true" : "false";

  json += ",\"locked\":";
  json += locked ? "true" : "false";

  json += ",\"stopped\":";
  json += stopFlag ? "true" : "false";

  json += ",\"elHome\":";
  json += elHomePressed() ? "true" : "false";

  json += ",\"el90\":";
  json += el90Pressed() ? "true" : "false";

  json += ",\"azHome\":";
  json += azHomePressed() ? "true" : "false";

  json += ",\"message\":\"";
  json += statusMessage;
  json += "\"";

  json += "}";

  return json;
}

// ============================================================
// ROOT
// ============================================================

void handleRoot()
{
  String html;

  html += "<!DOCTYPE html>";
  html += "<html>";
  html += "<head>";
  html += "<meta name='viewport' content='width=device-width'>";
  html += "<title>Satellite Rotator</title>";
  html += "</head>";

  html += "<body>";

  html += "<h1>ESP32 Satellite Rotator</h1>";

  html += "<h2>Position</h2>";

  html += "AZ: ";
  html += String(getAzAngle(), 2);
  html += "°<br>";

  html += "EL: ";
  html += String(getElAngle(), 2);
  html += "°<br><br>";

  html += "Status: ";
  html += statusMessage;
  html += "<br><br>";

  html += "<a href='/calibrate'>CALIBRATE</a><br>";
  html += "<a href='/home'>HOME</a><br>";
  html += "<a href='/stop'>STOP</a><br>";

  html += "</body>";
  html += "</html>";

  server.send(
    200,
    "text/html",
    html
  );
}

// ============================================================
// STATUS
// ============================================================

void handleStatus()
{
  server.send(
    200,
    "application/json",
    makeJSON()
  );
}

// ============================================================
// CALIBRATE
// ============================================================

void handleCalibrate()
{
  if (calibrationRunning)
  {
    server.send(
      409,
      "text/plain",
      "Calibration already running"
    );

    return;
  }

  bool result =
    calibrateSystem();

  server.send(
    result ? 200 : 500,
    "application/json",
    makeJSON()
  );
}

// ============================================================
// TARGET
// ============================================================
//
// /target?az=120&el=35
//
// AZ + EL start together.
//

void handleTarget()
{
  if (!server.hasArg("az") ||
      !server.hasArg("el"))
  {
    server.send(
      400,
      "text/plain",
      "Missing az or el"
    );

    return;
  }

  float az =
    server.arg("az").toFloat();

  float el =
    server.arg("el").toFloat();

  if (az < 0 || az > 360)
  {
    server.send(
      400,
      "text/plain",
      "AZ must be 0-360"
    );

    return;
  }

  if (el < 0 || el > 90)
  {
    server.send(
      400,
      "text/plain",
      "EL must be 0-90"
    );

    return;
  }

  if (!calibrated)
  {
    server.send(
      409,
      "text/plain",
      "System not calibrated"
    );

    return;
  }

  stopFlag = false;

  startAZ(az);
  startEL(el);

  statusMessage =
    "Target AZ=" +
    String(az, 2) +
    " EL=" +
    String(el, 2);

  server.send(
    200,
    "application/json",
    makeJSON()
  );
}

// ============================================================
// MOVE AZ
// ============================================================

void handleMoveAZ()
{
  if (!server.hasArg("angle"))
  {
    server.send(
      400,
      "text/plain",
      "Missing angle"
    );

    return;
  }

  float angle =
    server.arg("angle").toFloat();

  if (angle < 0 || angle > 360)
  {
    server.send(
      400,
      "text/plain",
      "AZ must be 0-360"
    );

    return;
  }

  stopFlag = false;

  startAZ(angle);

  server.send(
    200,
    "application/json",
    makeJSON()
  );
}

// ============================================================
// MOVE EL
// ============================================================

void handleMoveEL()
{
  if (!server.hasArg("angle"))
  {
    server.send(
      400,
      "text/plain",
      "Missing angle"
    );

    return;
  }

  float angle =
    server.arg("angle").toFloat();

  if (angle < 0 || angle > 90)
  {
    server.send(
      400,
      "text/plain",
      "EL must be 0-90"
    );

    return;
  }

  stopFlag = false;

  startEL(angle);

  server.send(
    200,
    "application/json",
    makeJSON()
  );
}

// ============================================================
// HOME EL
// ============================================================

bool homeEL()
{
  Serial.println("Manual EL HOME");

  enableMotors();

  digitalWrite(
    EL_DIR_PIN,
    !EL_UP_DIRECTION
  );

  long count = 0;

  while (!elHomePressed())
  {
    stepMotor(
      EL_STEP_PIN,
      CAL_STEP_DELAY_US
    );

    count++;

    if (count >= MAX_EL_CAL_STEPS)
    {
      return false;
    }
  }

  elSteps = 0;

  return true;
}

// ============================================================
// HOME AZ
// ============================================================

bool homeAZ()
{
  Serial.println("Manual AZ HOME");

  enableMotors();

  digitalWrite(
    AZ_DIR_PIN,
    !AZ_CW_DIRECTION
  );

  long count = 0;

  while (!azHomePressed())
  {
    stepMotor(
      AZ_STEP_PIN,
      CAL_STEP_DELAY_US
    );

    count++;

    if (count >= MAX_AZ_CAL_STEPS)
    {
      return false;
    }
  }

  azSteps = 0;

  return true;
}

// ============================================================
// HOME BOTH
// ============================================================

void handleHome()
{
  azMoving = false;
  elMoving = false;

  stopFlag = false;

  bool elOK =
    homeEL();

  bool azOK =
    homeAZ();

  if (elOK && azOK)
  {
    azSteps = 0;
    elSteps = 0;

    homed = true;

    locked = true;

    statusMessage =
      "Both axes HOME";
  }
  else
  {
    statusMessage =
      "HOME failed";
  }

  server.send(
    (elOK && azOK) ? 200 : 500,
    "application/json",
    makeJSON()
  );
}

// ============================================================
// STOP
// ============================================================

void handleStop()
{
  azMoving = false;
  elMoving = false;

  stopFlag = true;

  locked = true;

  // Keep enabled to hold antenna
  enableMotors();

  statusMessage =
    "STOP - motors holding";

  server.send(
    200,
    "application/json",
    makeJSON()
  );
}

// ============================================================
// LOCK
// ============================================================

void handleLock()
{
  azMoving = false;
  elMoving = false;

  locked = true;

  enableMotors();

  statusMessage =
    "Motors locked";

  server.send(
    200,
    "application/json",
    makeJSON()
  );
}

// ============================================================
// UNLOCK
// ============================================================

void handleUnlock()
{
  stopFlag = false;

  locked = false;

  enableMotors();

  statusMessage =
    "Ready";

  server.send(
    200,
    "application/json",
    makeJSON()
  );
}

// ============================================================
// SETUP
// ============================================================

void setup()
{
  Serial.begin(115200);

  delay(1000);

  Serial.println();
  Serial.println("=================================");
  Serial.println(" ESP32 SATELLITE ROTATOR");
  Serial.println("=================================");

  // ----------------------------------------------------------
  // Motor pins
  // ----------------------------------------------------------

  pinMode(
    EL_STEP_PIN,
    OUTPUT
  );

  pinMode(
    EL_DIR_PIN,
    OUTPUT
  );

  pinMode(
    EL_EN_PIN,
    OUTPUT
  );

  pinMode(
    AZ_STEP_PIN,
    OUTPUT
  );

  pinMode(
    AZ_DIR_PIN,
    OUTPUT
  );

  pinMode(
    AZ_EN_PIN,
    OUTPUT
  );

  // ----------------------------------------------------------
  // Limit switches
  // ----------------------------------------------------------

  pinMode(
    EL_HOME_PIN,
    INPUT_PULLUP
  );

  pinMode(
    EL_90_PIN,
    INPUT_PULLUP
  );

  pinMode(
    AZ_HOME_PIN,
    INPUT_PULLUP
  );

  // ----------------------------------------------------------
  // Safe motor state
  // ----------------------------------------------------------

  digitalWrite(
    EL_STEP_PIN,
    LOW
  );

  digitalWrite(
    AZ_STEP_PIN,
    LOW
  );

  enableMotors();

  // ----------------------------------------------------------
  // Print switches
  // ----------------------------------------------------------

  printSwitchStatus();

  // ----------------------------------------------------------
  // WiFi
  // ----------------------------------------------------------

  WiFi.mode(WIFI_STA);

  WiFi.begin(
    WIFI_SSID,
    WIFI_PASSWORD
  );

  Serial.print("Connecting WiFi");

  unsigned long startTime =
    millis();

  while (
    WiFi.status() != WL_CONNECTED &&
    millis() - startTime < 15000
  )
  {
    delay(500);
    Serial.print(".");
  }

  Serial.println();

  if (WiFi.status() == WL_CONNECTED)
  {
    Serial.print("ESP32 IP: ");

    Serial.println(
      WiFi.localIP()
    );
  }
  else
  {
    Serial.println(
      "WiFi connection failed"
    );
  }

  // ----------------------------------------------------------
  // Web server
  // ----------------------------------------------------------

  server.on(
    "/",
    HTTP_GET,
    handleRoot
  );

  server.on(
    "/status",
    HTTP_GET,
    handleStatus
  );

  server.on(
    "/calibrate",
    HTTP_GET,
    handleCalibrate
  );

  server.on(
    "/target",
    HTTP_GET,
    handleTarget
  );

  server.on(
    "/moveAZ",
    HTTP_GET,
    handleMoveAZ
  );

  server.on(
    "/moveEL",
    HTTP_GET,
    handleMoveEL
  );

  server.on(
    "/home",
    HTTP_GET,
    handleHome
  );

  server.on(
    "/stop",
    HTTP_GET,
    handleStop
  );

  server.on(
    "/lock",
    HTTP_GET,
    handleLock
  );

  server.on(
    "/unlock",
    HTTP_GET,
    handleUnlock
  );

  server.begin();

  Serial.println(
    "Web server started."
  );

  // ----------------------------------------------------------
  // Auto-calibrate on startup
  // ----------------------------------------------------------
  //
  // Blocking is fine here: no HTTP clients can be connected yet
  // since this runs before the first loop()/handleClient() call.
  //

  if (WiFi.status() == WL_CONNECTED)
  {
    Serial.println();
    Serial.println(
      "Running startup calibration..."
    );

    statusMessage =
      "Startup calibration running";

    calibrateSystem();
  }
  else
  {
    Serial.println();
    Serial.println(
      "Skipping startup calibration: WiFi not connected."
    );

    statusMessage =
      "Waiting for calibration";
  }
}

// ============================================================
// LOOP
// ============================================================

void loop()
{
  server.handleClient();

  updateMotors();

  delay(0);
}