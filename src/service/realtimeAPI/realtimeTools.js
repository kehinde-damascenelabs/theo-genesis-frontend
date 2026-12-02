// Function-calling tools exposed to the voice agent. The handlers live in
// ../function_calling.js; the names here must match the keys exported there.
export const realtimeTools = [
  {
    type: "function",
    name: "fetchWeatherForecast",
    description:
      "Gets current weather conditions using the restaurant ZIP code. Use `condition.text` for the weather, `temp_f` for °F, and `daily_chance_of_rain` to warn of rain.",
    parameters: {
      type: "object",
      properties: {
        zipCode: {
          type: "string",
          description: "The restaurant ZIP code",
        },
      },
      required: ["zipCode"],
    },
  },
  {
    type: "function",
    name: "createReservationEvent",
    description:
      "Creates a new restaurant reservation. Schedules the event in the user's Google Calendar and returns the created event details.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Name of the person making the reservation",
        },
        date: {
          type: "string",
          description: "Date of the reservation in YYYY-MM-DD format",
        },
        time: {
          type: "string",
          description:
            "Time of the reservation in HH:MM format (24-hour)",
        },
        partySize: {
          type: "integer",
          description: "Number of people in the reservation",
        },
        email: {
          type: "string",
          description: "Contact email for the reservation",
        },
        restaurantName: {
          type: "string",
          description: "Name of the restaurant for the reservation",
        },
        restaurantAddress: {
          type: "string",
          description: "Address of the restaurant",
        },
      },
      required: [
        "date",
        "name",
        "time",
        "partySize",
        "email",
        "restaurantName",
        "restaurantAddress",
      ],
    },
  },
  {
    type: "function",
    name: "updateReservationEvent",
    description:
      "Updates an existing restaurant reservation. Only specified fields will be updated.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "The name of the person who made the reservation (used to identify the reservation)",
        },
        date: {
          type: "string",
          description: "Date of the reservation in YYYY-MM-DD format",
        },
        time: {
          type: "string",
          description:
            "Time of the reservation in HH:MM format (24-hour)",
        },
        partySize: {
          type: "integer",
          description: "Number of people in the reservation",
        },
        email: {
          type: "string",
          description: "Contact email for the reservation",
        },
        restaurantName: {
          type: "string",
          description: "Name of the restaurant for the reservation",
        },
        restaurantAddress: {
          type: "string",
          description: "Address of the restaurant",
        },
        newName: {
          type: "string",
          description:
            "New name for the person making the reservation (if changing the name)",
        },
      },
      required: ["name"],
    },
  },
  {
    type: "function",
    name: "deleteReservationEvent",
    description: "Deletes an existing restaurant reservation.",
    parameters: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "The name of the person who made the reservation to delete",
        },
      },
      required: ["name"],
    },
  },
  {
    type: "function",
    name: "switchTab",
    description: "Switches the display to a different information tab",
    parameters: {
      type: "object",
      properties: {
        tabName: {
          type: "string",
          enum: ["Transcript", "Restaurant Info", "Menu", "Calendar"],
          description: "The name of the tab to switch to",
        },
      },
      required: ["tabName"],
    },
  },
];
