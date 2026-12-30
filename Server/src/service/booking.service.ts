import { prisma } from "../config/prisma.js"

type CreateBookingInput = {
  userId: number
  hotelId: number
  roomTypeId: number
  checkIn: string
  checkOut: string
  guests: number
  rooms: number
}

export async function createBooking(input: CreateBookingInput) {
  const { userId, hotelId, roomTypeId, checkIn, checkOut, guests, rooms,} = input

  const checkInDate = new Date(checkIn)
  const checkOutDate = new Date(checkOut)

  // 1. Validate the dates
  if (
    Number.isNaN(checkInDate.getTime()) ||
    Number.isNaN(checkOutDate.getTime())
  ) {
    throw new Error("Invalid booking dates.")
  }

  if (checkOutDate <= checkInDate) {
    throw new Error(
      "Check-out date must be after check-in date.",
    )
  }

  const SA_OFFSET = 2 * 60 * 60 * 1000 
  const toSADate = (date: Date) => new Date(date.getTime() + SA_OFFSET).toISOString().slice(0, 10)

  if (toSADate(checkInDate) < toSADate(new Date())) {
    throw new Error(
      "Check-in date cannot be in the past.",
    )
  }

  // 2. Validate guests and rooms
  if (!Number.isInteger(guests) || guests < 1) {
    throw new Error(
      "Number of guests must be at least 1.",
    )
  }

  if (!Number.isInteger(rooms) || rooms < 1) {
    throw new Error(
      "Number of rooms must be at least 1.",
    )
  }

  // 3. Find the selected room type
  const roomType = await prisma.roomType.findUnique({
    where: {
      id: roomTypeId,
    },

    include: {
      hotel: true,
    },
  })

  if (!roomType) {
    throw new Error("Room type not found.")
  }

  if (!roomType.hotel.active) {
  throw new Error(
    "This hotel is not currently accepting new bookings."
  )
}

  // Makes sure the room belongs to the hotel sent by the frontend.
  if (roomType.hotelId !== hotelId) {
    throw new Error(
      "This room does not belong to the selected hotel.",
    )
  }

  // 4. Check room capacity
  const maximumGuests = roomType.capacity * rooms

  if (guests > maximumGuests) {
    throw new Error(`These rooms can accommodate a maximum of ${maximumGuests} guests.`,)
  }

  if (rooms > roomType.quantity) {
    throw new Error(
      "You selected more rooms than this hotel has available.",
    )
  }

  const nights = Math.ceil((checkOutDate.getTime() - checkInDate.getTime()) / (1000 * 60 * 60 * 24))
  const nightlyPrice = Number(roomType.price)
  const totalPrice = nightlyPrice * nights * rooms

  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "RoomType" WHERE id = ${roomTypeId} FOR UPDATE` // locks this room type, so two people can't take the last room together

    const holdStart = new Date(Date.now() - 30 * 60 * 1000) // unpaid bookings only hold a room for 30 minutes
    const overlapping = await tx.booking.aggregate({
       _sum: { rooms: true },
       where: {
         roomTypeId,
         checkIn: { lt: checkOutDate },
         checkOut: { gt: checkInDate },
         OR: [
           { status: "CONFIRMED" },
           { status: "PENDING", createdAt: { gte: holdStart } },
        ],
      },
    })

    const availableRooms = roomType.quantity - (overlapping._sum.rooms ?? 0)

    if (rooms > availableRooms) {
      throw new Error(`Only ${Math.max(availableRooms, 0)} room(s) are available for those dates.`)
    }

    return tx.booking.create({
      data: {
        userId, hotelId, roomTypeId, guests, rooms, nightlyPrice, totalPrice,
        checkIn: checkInDate,
        checkOut: checkOutDate,
        status: "PENDING",
      },
      include: { user: true, hotel: true, roomType: true },
    })
  })
}

export async function getBookingsForUser( auth0Id: string,) {
  // Find the logged-in user in our database.
  const user = await prisma.user.findUnique({
    where: {
      auth0Id,
    },
  })

  // If the Auth0 user has not been synced yet, they simply have no bookings.
  if (!user) {
    return []
  }

  // Return only bookings owned by this user.
  return prisma.booking.findMany({
    where: { userId: user.id, },

    include: {
              hotel: true,
              roomType: true,
            },

    orderBy: { createdAt: "desc", },
  })
}

export async function cancelBookingForUser(
  bookingId: number,
  auth0Id: string,
) {
  // Find the logged-in user.
  const user = await prisma.user.findUnique({
    where: {
      auth0Id,
    },
  })

  if (!user) {
    throw new Error("User not found.")
  }

  // Find the booking and make sure it belongs to this user.
  const booking = await prisma.booking.findFirst({
    where: {
             id: bookingId,
             userId: user.id,
          },
     })

  if (!booking) {
    throw new Error("Booking not found or you do not have permission to cancel it.",)
  }

  if (booking.status === "CANCELLED") {
    throw new Error("Booking is already cancelled.")
  }

  if (booking.status === "COMPLETED") {
    throw new Error(
      "Completed bookings cannot be cancelled.",
    )
  }

  // Update the booking status.
  return prisma.booking.update({
    where: {
             id: booking.id,
         },

    data: {
            status: "CANCELLED",
         },

    include: { hotel: true, roomType: true, },
  })
} 