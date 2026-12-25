/* UPSTREAM(@dnd-kit/core@6.3.1): KeyboardSensor.attach adds its keydown listener in a
   zero-delay setTimeout after the key that lifts the item, so a key sent before that timer
   has run never reaches the sensor. */
export function keyboardSensorListens(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
