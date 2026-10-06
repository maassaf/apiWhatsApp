import { ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import {
  IsEnum,
  IsInt,
  IsUUID,
  Max,
  Min,
  ValidateIf,
} from "class-validator";
import { ClientWebhookEventType } from "../client-webhook.types.js";

const present = (_: unknown, value: unknown): boolean => value !== undefined;

export enum ClientWebhookDeliveryState {
  PENDING = "PENDING",
  PROCESSING = "PROCESSING",
  DELIVERED = "DELIVERED",
  FAILED = "FAILED",
}

export class ListClientWebhookDeliveriesQueryDto {
  @ApiPropertyOptional({
    enum: ["all", ...Object.values(ClientWebhookDeliveryState)],
    default: "all",
  })
  @IsEnum({
    all: "all",
    ...ClientWebhookDeliveryState,
  })
  status: "all" | ClientWebhookDeliveryState = "all";

  @ApiPropertyOptional({ format: "uuid" })
  @ValidateIf(present)
  @IsUUID("4")
  endpointId?: string;

  @ApiPropertyOptional({ enum: ClientWebhookEventType })
  @ValidateIf(present)
  @IsEnum(ClientWebhookEventType)
  eventType?: ClientWebhookEventType;

  @ApiPropertyOptional({
    format: "uuid",
    description: "Exclusive UUIDv4 cursor owned by this tenant",
  })
  @ValidateIf(present)
  @IsUUID("4")
  cursor?: string;

  @ApiPropertyOptional({ minimum: 1, maximum: 100, default: 50 })
  @Transform(({ value }: { value: unknown }) =>
    typeof value === "string" && /^[1-9][0-9]{0,2}$/.test(value)
      ? Number(value)
      : value,
  )
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;
}
