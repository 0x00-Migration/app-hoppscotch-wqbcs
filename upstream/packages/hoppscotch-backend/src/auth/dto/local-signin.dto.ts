import { IsEmail, IsString, MaxLength, MinLength } from 'class-validator';

/**
 * Inputs for the offline/local account sign-in flow (Dopame OS build).
 *
 * The local flow replaces the magic-link flow, which cannot work on a
 * machine without outbound mail access.
 */
export class LocalSignInDto {
  @IsEmail()
  email: string;

  @IsString()
  @MinLength(8)
  @MaxLength(128)
  password: string;
}